/**
 * Replays recent main commits through the shipped selector with and without function-level carry
 * (`plugins/project-checks/src/function-carry.ts`), against one recording run of this checkout, and prints what each
 * would run.
 *
 *   node verification/bench/test-select/carry.ts --map <dependencies.json>
 *     [--durations <results.json>] [--commits 40] [--from <revision, default trunk()>] [--out <json>] [--apply <index>]
 *
 * The recording is of this checkout (R). A commit C cannot be replayed forward on R (its edits are already in it), so
 * each change is C undone: `before` is R, `after` is R with C's diff reverse-applied, for the modified source files the
 * reverse patch applies to. Undoing C edits the same functions C edited, by the same amount, so the selector faces the
 * same shape of change. Only unit files with a recording count: the selection without carry is cut to them, so both
 * columns answer for the same files.
 *
 * `--apply <index>` writes commit `index`'s undone files into the checkout (and prints the carried files, then the
 * selected ones, as two lines) so a caller can run them and check that every carried file still passes, then puts R
 * back with `jj restore <paths>` in an empty change.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Option, Schema } from 'effect'
// oxlint-disable-next-line no-restricted-imports -- a one-off bench: synchronous jj and git calls keep the replay loop flat
import { execFileSync } from 'node:child_process'
import { TestSelectCore } from '../../../plugins/project-checks/src/test-select.ts'

const root = new URL('../../../', import.meta.url).pathname.replace(/\/$/u, '')
const flag = (name: string) => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}
const sh = (command: string, args: ReadonlyArray<string>, input?: string) =>
  execFileSync(command, args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, input, stdio: ['pipe', 'pipe', 'pipe'] })

/** C's diff, undone on R: per modified source file the reverse patch applies to, its text after the undo. */
const undone = (commit: string): ReadonlyMap<string, string> => {
  const summary = sh('jj', ['--no-pager', '--color=never', '--ignore-working-copy', 'diff', '--summary', '-r', commit])
  const out = new Map<string, string>()
  for (const line of summary.split('\n')) {
    const match = /^M (.+\.(?:ts|tsx|mts|js|mjs))$/u.exec(line)
    if (match === null || match[1] === undefined || match[1].endsWith('.test.ts')) continue
    const file = match[1]
    const patch = sh('jj', ['--no-pager', '--color=never', '--ignore-working-copy', 'diff', '--git', '-r', commit, file])
    const scratch = sh('mktemp', ['-d']).trim()
    try {
      sh('mkdir', ['-p', `${scratch}/${file.slice(0, file.lastIndexOf('/'))}`])
      sh('cp', [`${root}/${file}`, `${scratch}/${file}`])
      execFileSync('git', ['apply', '-R', '--unidiff-zero', '-'], { cwd: scratch, input: patch, stdio: ['pipe', 'pipe', 'pipe'] })
      out.set(file, sh('cat', [`${scratch}/${file}`]))
    } catch {
      // C's lines are no longer in R as C left them: a later commit moved them, so this file is not part of the replay.
    } finally {
      sh('rm', ['-rf', scratch])
    }
  }
  return out
}

/** The slice of vitest's JSON results this reads: each unit file's duration in milliseconds. */
const Results = Schema.Struct({
  projects: Schema.Record(
    Schema.String,
    Schema.Struct({ files: Schema.Record(Schema.String, Schema.Struct({ duration: Schema.optionalKey(Schema.Number) })) }),
  ),
})

/** One replayed change: how many covered files the selector picks without and with carry, and their recorded seconds. */
interface Row {
  readonly commit: string
  readonly changed: ReadonlyArray<string>
  readonly selected: number
  readonly kept: number
  readonly carried: ReadonlyArray<string>
  readonly seconds: number
  readonly keptSeconds: number
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const map = flag('map')
  // The coverage is the one this checkout's recording left (`node_modules/.vitest/coverage`, or a merged coverage.json).
  if (map === undefined) return yield* Effect.die('--map is required')
  const records = yield* TestSelectCore.foldRecords({ cwd: root, texts: [yield* fs.readFileString(map)] })
  const coverage = yield* TestSelectCore.coverageOf(root)
  // The same run's read trace, as a gate has it: a test that opens a changed file is selected for that, not carried.
  const traces = yield* TestSelectCore.tracedReads(root)
  if (Option.isNone(coverage) || Option.isNone(records)) return yield* Effect.die('no record or no coverage in this checkout')
  const covered = new Set(coverage.value.keys())
  const durations = new Map<string, number>()
  const resultsPath = flag('durations')
  if (resultsPath !== undefined) {
    const results = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Results))(yield* fs.readFileString(resultsPath))
    for (const [file, value] of Object.entries(results.projects['unit']?.files ?? {})) durations.set(file, (value.duration ?? 0) / 1000)
  }
  const seconds = (files: ReadonlyArray<string>) => Math.round(files.reduce((sum, file) => sum + (durations.get(file) ?? 0), 0))
  const count = Number(flag('commits') ?? '40')
  const commits = sh('jj', [
    '--no-pager',
    '--color=never',
    '--ignore-working-copy',
    'log',
    '--no-graph',
    '-r',
    `ancestors(${flag('from') ?? 'trunk()'}, ${String(count)}) ~ root()`,
    '-T',
    'commit_id.short(12) ++ " " ++ description.first_line() ++ "\\n"',
  ])
    .split('\n')
    .filter(Boolean)
  const universe = [...covered]
  const rows: Array<Row> = []
  const forced: Array<string> = []
  const apply = flag('apply')
  for (const [index, line] of commits.entries()) {
    if (apply !== undefined && Number(apply) !== index) continue
    const commit = line.slice(0, 12)
    const after = undone(commit)
    if (after.size === 0) continue
    const answer = (withCoverage: boolean) =>
      TestSelectCore.answer({
        root,
        changes: [...after.keys()].map(path => ({ status: 'M', path })),
        records,
        traces,
        universe: Effect.succeed(universe),
        text: file => fs.readFileString(file).pipe(Effect.orElseSucceed(() => '')),
        after: file => (after.has(file) ? Effect.succeed(Option.fromUndefinedOr(after.get(file))) : Effect.option(fs.readFileString(`${root}/${file}`))),
        before: file => Effect.option(fs.readFileString(`${root}/${file}`)),
        coverage: withCoverage ? coverage : Option.none(),
      })
    const plain = yield* answer(false)
    const carried = yield* answer(true)
    if (plain._tag !== 'Selected' || carried._tag !== 'Selected') {
      forced.push(line)
      continue
    }
    const base = plain.files.filter(file => covered.has(file))
    const kept = carried.files.filter(file => covered.has(file))
    const row: Row = {
      commit: line,
      changed: [...after.keys()],
      selected: base.length,
      kept: kept.length,
      carried: carried.carried ?? [],
      seconds: seconds(base),
      keptSeconds: seconds(kept),
    }
    rows.push(row)
    if (apply !== undefined) {
      for (const [file, text] of after) yield* fs.writeFileString(`${root}/${file}`, text)
      process.stdout.write(`${(carried.carried ?? []).join(' ')}\n${kept.join(' ')}\n`)
      return
    }
    process.stdout.write(
      `${String(index).padStart(3)} ${line.slice(0, 70).padEnd(70)} files ${String(base.length).padStart(4)} -> ${String(kept.length).padStart(4)}   s ${String(row.seconds).padStart(5)} -> ${String(row.keptSeconds).padStart(5)}\n`,
    )
  }
  const sum = (pick: (row: Row) => number) => rows.reduce((total, row) => total + pick(row), 0)
  process.stdout.write(
    `\n${String(rows.length)} changes (${String(forced.length)} forced the full suite): files ${String(sum(row => row.selected))} -> ${String(sum(row => row.kept))}, seconds ${String(sum(row => row.seconds))} -> ${String(sum(row => row.keptSeconds))}\n`,
  )
  const out = flag('out')
  if (out !== undefined) yield* fs.writeFileString(out, `${JSON.stringify({ rows, forced }, undefined, 2)}\n`)
})

Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer))).catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`)
  process.exitCode = 1
})
