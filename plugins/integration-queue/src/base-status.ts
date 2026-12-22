import { Array, Clock, Effect, FileSystem, Option, Path, Ref, Schema } from 'effect'
import { LedgerFormat, type LedgerRow, type HostLedger } from './landing-ledger.ts'

/**
 * The tree-health circuit breaker (refusal-drop C1): one record per main sha of what is red there, and the hold that
 * keeps ordinary lines out of the gate while the newest main is confirmed red.
 *
 * A record is `<state>/base-status/<sha>.json`: the red test ids, the static diagnostics without line numbers, and,
 * for every red test file, the inputs the test map says it reads (`dependencies.json` modules, the read trace's
 * `reads.json`), or null when the map does not know the file. main-check writes the whole answer for a sha (`checked
 * *`); a gate whose without-patch rerun confirmed a base red adds what it saw. A red counts only when its file ran on
 * that sha: a known-reds file carries the previous main's reds forward, and those are suspects, not confirmations.
 *
 * The hold (Chromium's dependency-scoped rule, lead 2026-12-13): while the newest main is red on X, a line dispatches
 * only when it is a fix (an `l-fix-` branch, an enqueue marked `fix`, or a line that changes a red test file), which goes
 * to the head of the queue, or when it touches none of X's inputs. Any other line is `held`, not refused. A held line
 * wakes once, oldest first, when a later sha ran its red files green, and dispatches anyway after
 * `maxHoldSeconds` with a note. A line whose files nothing can answer, or an X whose inputs the map does not know, holds:
 * an incomplete answer is unknown, never green.
 */

const BaseStatusRecord = Schema.Struct({
  sha: Schema.String,
  /** Epoch milliseconds of the newest write. */
  at: Schema.Number,
  source: Schema.Literals(['gate', 'main-check']),
  /** The whole unit project ran on this sha (main-check's `checked *`). */
  complete: Schema.Boolean,
  /** The test files that ran on this sha, when not complete. */
  checked: Schema.Array(Schema.String),
  reds: Schema.Array(Schema.String),
  /** Static diagnostics as `file rule message`, line and column numbers stripped. */
  diagnostics: Schema.Array(Schema.String),
  /** Per red test file: the paths it reads, or null when the test map does not know it. */
  inputs: Schema.Record(Schema.String, Schema.NullOr(Schema.Array(Schema.String))),
})
type BaseStatusRecord = typeof BaseStatusRecord.Type

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(BaseStatusRecord))

const DependencyMap = Schema.Struct({
  projects: Schema.Struct({
    unit: Schema.Struct({
      modules: Schema.Array(Schema.String),
      files: Schema.Record(Schema.String, Schema.Struct({ deps: Schema.Array(Schema.Number) })),
      config: Schema.optionalKey(Schema.Struct({ deps: Schema.optionalKey(Schema.Array(Schema.Number)) })),
      globalSetup: Schema.optionalKey(Schema.Struct({ deps: Schema.optionalKey(Schema.Array(Schema.Number)) })),
    }),
  }),
})
const decodeDependencies = Schema.decodeUnknownOption(Schema.fromJsonString(DependencyMap))

const ReadTrace = Schema.Struct({
  files: Schema.Record(
    Schema.String,
    Schema.Struct({ read: Schema.Array(Schema.String), listed: Schema.Array(Schema.String), probed: Schema.Array(Schema.String) }),
  ),
})
const decodeReads = Schema.decodeUnknownOption(Schema.fromJsonString(ReadTrace))

type TestMap = (file: string) => Option.Option<ReadonlyArray<string>>

const epochOf = (time: string) => {
  const parsed = Date.parse(time.replace(' ', 'T'))
  return Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000)
}

const fileOf = (id: string) => id.split(' > ')[0] ?? id

/** The record and hold rules, as functions of text. */
export class BaseStatusRules {
  /**
   * A known-reds file (`main <sha> <time>`, `checked <file>` / `checked *`, `red <file> > <test>`): the sha and the reds
   * that ran on it. None when the header is missing.
   */
  static knownReds(text: string) {
    const lines = text.split('\n')
    const head = /^main ([0-9a-f]{7,64})\b/u.exec(lines[0] ?? '')
    if (head?.[1] === undefined) return Option.none()
    const checked = Array.flatMap(lines, line => (line.startsWith('checked ') ? [line.slice('checked '.length).trim()] : []))
    const complete = checked.includes('*')
    const ran = new Set(checked)
    const reds = Array.flatMap(lines, line => {
      if (!line.startsWith('red ')) return []
      const id = line.slice('red '.length).trim()
      return complete || ran.has(fileOf(id)) ? [id] : []
    })

    return Option.some({ sha: head[1], complete, checked: Array.filter(checked, file => file !== '*'), reds })
  }

  /** A diagnostic without the line and column numbers that move with every edit above it. */
  static fingerprint(diagnostic: string) {
    return diagnostic
      .replace(/:\d+(?::\d+)?\b/gu, '')
      .replace(/\(\d+,\s*\d+\)/gu, '')
      .replace(/\s+/gu, ' ')
      .trim()
  }

  /**
   * A complete main-check run replaces what the sha knew; anything else adds to it. Diagnostics are the exception: a
   * writer that stores none for the sha (the consumer importing main-check's known reds) says nothing about the ones a
   * writer that saw them stored, and both describe the same sha. Two writers land a tick apart, so a drop here would
   * lose the static diagnostics M3's comparison reads on most runs.
   */
  static merge(before: Option.Option<BaseStatusRecord>, next: BaseStatusRecord): BaseStatusRecord {
    if (Option.isNone(before) || before.value.sha !== next.sha) return next
    const old = before.value
    const diagnostics = Array.dedupe([...old.diagnostics, ...next.diagnostics])
    if (next.source === 'main-check' && next.complete) return { ...next, diagnostics }

    return {
      ...next,
      source: old.source === 'main-check' || next.source === 'main-check' ? 'main-check' : 'gate',
      complete: old.complete || next.complete,
      checked: Array.dedupe([...old.checked, ...next.checked]),
      reds: Array.dedupe([...old.reds, ...next.reds]),
      diagnostics,
      inputs: { ...old.inputs, ...next.inputs },
    }
  }

  /**
   * `status --sha`: `red <ids>` (one per line after the word) for a confirmed red, `green` only when the whole project
   * ran there, else `unknown`: a gate that saw ten files green says nothing of the rest.
   */
  static answer(record: Option.Option<BaseStatusRecord>) {
    if (Option.isNone(record)) return 'unknown'
    const ids = [...record.value.reds, ...record.value.diagnostics]
    if (!Array.isReadonlyArrayEmpty(ids)) return `red ${ids.join('\n')}`

    return record.value.complete ? 'green' : 'unknown'
  }

  /** A held line wakes when every red file it waits on ran on this sha and is red no more. */
  static recovered(record: BaseStatusRecord, on: ReadonlyArray<string>) {
    const red = BaseStatusRules.redFiles(record)

    return Array.every(on, file => (record.complete || record.checked.includes(file)) && !red.includes(file))
  }

  /** The files a record is red in: every red test file and every file a diagnostic names. */
  static redFiles(record: BaseStatusRecord) {
    return Array.dedupe([...record.reds.map(fileOf), ...Array.flatMap(record.diagnostics, diagnostic => Option.toArray(BaseStatusRules.path(diagnostic)))])
  }

  /** The repo path a diagnostic names, when it names one. */
  static path(diagnostic: string): Option.Option<string> {
    return Option.fromNullishOr(/[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+\.[a-z]{1,5}/u.exec(diagnostic)?.[0])
  }

  /** The test map's answer for one test file: itself, its recorded modules, the config's, and its read trace. */
  static testMap(dependencies: string, reads: string): TestMap {
    const deps = decodeDependencies(dependencies)
    const trace = Option.getOrUndefined(Option.map(decodeReads(reads), found => found.files))

    return file => {
      if (Option.isNone(deps)) return Option.none()
      const unit = deps.value.projects.unit
      const entry = unit.files[file]
      if (entry === undefined) return Option.none()
      const shared = [...(unit.config?.deps ?? []), ...(unit.globalSetup?.deps ?? [])]
      const modules = Array.flatMap([...entry.deps, ...shared], index => Option.toArray(Option.fromNullishOr(unit.modules[index])))
      const traced = trace?.[file]
      const read = traced === undefined ? [] : [...traced.read, ...traced.listed, ...traced.probed]

      return Option.some(Array.dedupe([file, ...modules, ...read]))
    }
  }

  /** `held: main <sha> red in [<files>]: …`, as the ledger keeps it. */
  static heldDetail(main: string, files: ReadonlyArray<string>, maxHoldSeconds: number) {
    return `held: main ${main} red in [${files.join(' ')}]: the line touches their inputs; wakes on a sha without them or after ${String(Math.round(maxHoldSeconds / 60))} min`
  }

  /** The red files a held event waits on. */
  static heldOn(detail: string): ReadonlyArray<string> {
    const list = /^held: main \S+ red in \[([^\]]*)\]/u.exec(detail)?.[1]
    return list === undefined ? [] : Array.filter(list.split(' '), file => file !== '')
  }

  /** A fix: an `l-fix-` branch, an enqueue that said `fix`, or a line that changes a red test file. */
  static fix(branch: string, entry: ReadonlyArray<LedgerRow>, files: Option.Option<ReadonlyArray<string>>, redFiles: ReadonlyArray<string>) {
    if (branch.startsWith('l-fix-')) return true
    if (Array.some(entry, row => row.state === 'queued' && /^by=\S*(?:\s.*)?\bfix\b/u.test(row.detail))) return true

    return Option.exists(files, list => Array.some(list, file => redFiles.includes(file)))
  }

  /**
   * The red files a line holds on: those whose inputs it touches. Every red file when its files are unknown; a red file
   * whose inputs the map does not know holds every line.
   */
  static touched(files: Option.Option<ReadonlyArray<string>>, record: BaseStatusRecord): ReadonlyArray<string> {
    const red = BaseStatusRules.redFiles(record)
    if (Option.isNone(files)) return red
    const changed = new Set(files.value)

    return Array.filter(red, file => {
      const inputs = record.inputs[file]
      if (inputs === undefined || inputs === null) return true
      return changed.has(file) || Array.some(inputs, input => changed.has(input))
    })
  }
}

/** The records, one JSON file per main sha. */
export const makeBaseStatusStore = Effect.fnUntraced(function* (input: { readonly directory: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folder = path.join(input.directory, 'base-status')

  /** The record of a sha, by its full name or a prefix of at least 7 characters. */
  const read = Effect.fn('base status read')(function* (sha: string) {
    if (sha.length < 7) return Option.none<BaseStatusRecord>()
    const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const name = Array.findFirst(names, entry => entry.endsWith('.json') && (entry.startsWith(sha) || sha.startsWith(entry.slice(0, -'.json'.length))))
    if (Option.isNone(name)) return Option.none<BaseStatusRecord>()
    const text = yield* fs.readFileString(path.join(folder, name.value)).pipe(Effect.option)

    return Option.flatMap(text, decodeRecord)
  })

  const write = Effect.fn('base status write')(function* (record: Omit<BaseStatusRecord, 'at'>) {
    const at = yield* Clock.currentTimeMillis
    yield* fs.makeDirectory(folder, { recursive: true })
    const merged = BaseStatusRules.merge(yield* read(record.sha), { ...record, at })
    const target = path.join(folder, `${merged.sha}.json`)
    yield* fs.writeFileString(`${target}.tmp`, `${JSON.stringify(merged)}\n`)
    yield* fs.rename(`${target}.tmp`, target)

    return merged
  })

  /** The test map in a folder (`dependencies.json`, `reads.json`), read once per call. */
  const testMap = Effect.fn('base status test map')(function* (folder: Option.Option<string>) {
    if (Option.isNone(folder)) return (() => Option.none()) satisfies TestMap
    const text = (name: string) => fs.readFileString(path.join(folder.value, name)).pipe(Effect.orElseSucceed(() => ''))

    return BaseStatusRules.testMap(yield* text('dependencies.json'), yield* text('reads.json'))
  })

  /** A record from what a writer saw: the inputs of every red file come from the test map. */
  const record = Effect.fn('base status record')(function* (input: {
    readonly sha: string
    readonly source: 'gate' | 'main-check'
    readonly complete: boolean
    readonly checked: ReadonlyArray<string>
    readonly reds: ReadonlyArray<string>
    readonly diagnostics: ReadonlyArray<string>
    readonly map: Option.Option<string>
  }) {
    const files = Array.dedupe(input.reds.map(fileOf))
    const map = Array.isReadonlyArrayEmpty(files) ? () => Option.none() : yield* testMap(input.map)
    const inputs = Object.fromEntries(files.map(file => [file, Option.getOrNull(map(file))]))

    return yield* write({
      sha: input.sha,
      source: input.source,
      complete: input.complete,
      checked: input.checked,
      reds: input.reds,
      diagnostics: Array.dedupe(input.diagnostics.map(BaseStatusRules.fingerprint)),
      inputs,
    })
  })

  /** A known-reds file as a record: main-check's when the whole project ran on the sha, else a gate's. */
  const importKnownReds = Effect.fn('base status import')(function* (text: string, map: Option.Option<string>) {
    const found = BaseStatusRules.knownReds(text)
    if (Option.isNone(found)) return Option.none<BaseStatusRecord>()
    const { sha, complete, checked, reds } = found.value

    return Option.some(yield* record({ sha, source: complete ? 'main-check' : 'gate', complete, checked, reds, diagnostics: [], map }))
  })

  return { read, write, record, importKnownReds }
})

type Ledger = HostLedger
type Store = Effect.Success<ReturnType<typeof makeBaseStatusStore>>

/**
 * The hold: one `review` per consumer turn, then `order` puts the fixes it found at the head of the queued lines. In
 * `shadow` mode it changes nothing: each decision it would take is logged once (`hold (shadow): …`), to be measured
 * before the hold goes on.
 */
export const makeBaseHold = Effect.fnUntraced(function* (input: {
  readonly mode: 'shadow' | 'on'
  /** One line to the queue log. */
  readonly log: (text: string) => Effect.Effect<void>
  readonly ledger: Ledger
  readonly store: Store
  /** The newest main sha (a prefix is enough), or empty when nothing answers. */
  readonly main: Effect.Effect<string>
  readonly lineFiles: (branch: string) => Effect.Effect<Option.Option<ReadonlyArray<string>>>
  readonly maxHoldSeconds: number
  /** Lines the hold leaves alone (the guard's excused lines, still on the base they were refused on). */
  readonly skip: (row: LedgerRow, main: string) => boolean
}) {
  const fixes = yield* Ref.make<ReadonlySet<number>>(new Set())
  const shadowed = yield* Ref.make<ReadonlySet<string>>(new Set())
  const now = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))
  const shadow = Effect.fnUntraced(function* (row: LedgerRow, decision: string) {
    const key = `${String(row.seq)} ${decision}`
    if ((yield* Ref.get(shadowed)).has(key)) return
    yield* Ref.update(shadowed, seen => new Set([...seen, key]))
    yield* input.log(`=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} hold (shadow): ${String(row.seq)} ${row.branch} would be ${decision}`)
  })

  const review = Effect.fn('base hold review')(function* () {
    const main = yield* input.main
    const record = main === '' ? Option.none<BaseStatusRecord>() : yield* input.store.read(main)
    const rows = yield* input.ledger.rows
    const latest = LedgerFormat.latest(rows)
    const current = yield* now
    const redNow = Option.match(record, { onNone: (): ReadonlyArray<string> => [], onSome: BaseStatusRules.redFiles })
    // Held lines first, oldest first: a cap over or a later sha without their reds wakes them, once.
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- ledger appends in sequence order
    for (const row of latest) {
      if (row.state !== 'held') continue
      const on = BaseStatusRules.heldOn(row.detail)
      if (current - epochOf(row.at) > input.maxHoldSeconds) {
        yield* input.ledger.append(
          row.seq,
          row.branch,
          'queued',
          `hold over ${String(Math.round(input.maxHoldSeconds / 60))} min: dispatching anyway; main ${main === '' ? '?' : main} ${Option.isSome(record) ? (BaseStatusRules.answer(record).split('\n')[0] ?? '') : 'unknown'}`,
        )
      } else if (Option.isSome(record) && BaseStatusRules.recovered(record.value, on)) {
        yield* input.ledger.append(row.seq, row.branch, 'queued', `woken: main ${main} is no longer red in [${on.join(' ')}]`)
      }
    }
    const found = new Set<number>()
    if (Option.isSome(record) && !Array.isReadonlyArrayEmpty(redNow)) {
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one line at a time: each answer may need a lander's clone
      for (const row of latest) {
        if (row.state !== 'queued' || input.skip(row, main)) continue
        const entry = Array.filter(rows, other => other.seq === row.seq)
        // A line the cap already let through is never held again: the hold delays, it never parks a line twice.
        if (Array.some(entry, other => other.detail.startsWith('hold over '))) continue
        const files = yield* input.lineFiles(row.branch)
        if (BaseStatusRules.fix(row.branch, entry, files, redNow)) {
          if (input.mode === 'shadow') yield* shadow(row, `moved to the head as a fix (main ${main} red)`)
          else found.add(row.seq)
          continue
        }
        const touched = BaseStatusRules.touched(files, record.value)
        if (Array.isReadonlyArrayEmpty(touched)) continue
        const detail = BaseStatusRules.heldDetail(main, touched, input.maxHoldSeconds)
        if (input.mode === 'shadow') yield* shadow(row, detail)
        else yield* input.ledger.append(row.seq, row.branch, 'held', detail)
      }
    }
    yield* Ref.set(fixes, found)
  })

  /** Queued `<seq>:<branch>` lines with the fixes the last review found moved to the head, FIFO otherwise. */
  const order = Effect.fn('base hold order')(function* (lines: ReadonlyArray<string>) {
    const fix = yield* Ref.get(fixes)
    const isFix = (line: string) => fix.has(Number(line.slice(0, line.indexOf(':'))))

    return [...Array.filter(lines, isFix), ...Array.filter(lines, line => !isFix(line))]
  })

  return { review, order }
})
