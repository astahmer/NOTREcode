import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Console, Duration, Effect, FileSystem, Option, Path, Schema, Stdio } from 'effect'

/**
 * `node tooling/land-queue/verdict-notes.ts --base <rev> --selected <file> --reads <reads.json> [--line]`: the two facts
 * a landing verdict carries about test coverage, both advice only and never a refusal (2026-12-08,
 * tooling/land-queue/README.md):
 *
 * - `untested`: the changed files no selected `unit` file read. The read set is main-check's traced-reader record
 *   (`reads.json`, `tooling/vitest/trace-reads.ts`), so a data file a test opens at run time counts as read and a source
 *   file only a deferred test would have read counts as untested — the class of escape that landed `notre fleet drain`
 *   with no recorded edge to `apps/cli/test/contract.test.ts`.
 * - the test lock: the test files the line deleted, edited or added, and what it newly skipped (added `it.skip`/`todo`
 *   markers net of the ones removed), so a reviewer sees a weakened test without reading the diff.
 *
 * `--json` (the default) prints the record the verdict file keeps; `--line` prints the verdict clause. A checkout with no
 * read trace says `untested unknown`, never zero: unknown is not absent.
 */

/** One unit file's traced reads, as main-check's merged `reads.json` records them (paths relative to the checkout). */
const FileTrace = Schema.Struct({
  read: Schema.Array(Schema.String),
  listed: Schema.Array(Schema.String),
  probed: Schema.Array(Schema.String),
})

const TraceFile = Schema.Struct({ version: Schema.Literal(1), files: Schema.Record(Schema.String, FileTrace) })
type TraceFile = typeof TraceFile.Type

/** What the line did to tests: every path relative to the checkout. */
const Lock = Schema.Struct({
  edited: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
  added: Schema.Array(Schema.String),
  /** Added skip/todo markers net of the removed ones; a file with none is absent. */
  skipped: Schema.Array(Schema.Struct({ file: Schema.String, added: Schema.Number, removed: Schema.Number })),
})
type Lock = typeof Lock.Type

const Notes = Schema.Struct({
  /** `null` when nothing recorded what the selected files read: the honest answer is unknown, not zero. */
  untested: Schema.NullOr(Schema.Array(Schema.String)),
  why: Schema.optionalKey(Schema.String),
  lock: Lock,
})
type Notes = typeof Notes.Type

/** A changed path and its git status letter: `A` added, `D` deleted, `M` modified (renames are disabled). */
interface Change {
  readonly path: string
  readonly status: string
}

/** A `unit` or `system` test file: the lock's subject, never untested itself. */
const testFile = (path: string) => /\.test\.[cm]?[jt]sx?$/u.test(path)

/** A line that skips or postpones a test, or stops it from running (`skipIf`, `xit`, `.todo`). */
const skipMarker = /\b(?:it|test|describe|context|suite)\.(?:skip|todo|skipIf)\b|\b(?:xit|xtest|xdescribe)\s*\(/u

const flag = (args: ReadonlyArray<string>, name: string) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}

/** The merged read traces beside the record; a missing or malformed file is none, never a throw. */
const readTraces = Effect.fn('verdict notes read traces')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))

  if (text === '') return Option.none<TraceFile>()
  return Schema.decodeUnknownOption(Schema.fromJsonString(TraceFile))(text)
})

/** `git diff --name-status -z --no-renames`: status and path are each NUL-terminated, so a name may hold anything. */
const parseStatus = (output: string): ReadonlyArray<Change> => {
  const fields = output.split('\u0000')
  const changes: Array<Change> = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = fields[index] ?? ''
    const path = fields[index + 1] ?? ''
    if (status === '' || path === '') continue
    changes.push({ path, status: status.charAt(0) })
  }
  return changes
}

const run = (input: { readonly cwd: string; readonly args: ReadonlyArray<string> }) =>
  captureProcess({ command: 'git', args: [...input.args], cwd: input.cwd, timeout: Duration.seconds(30), maxBytes: 8 * 1024 * 1024 })

const changed = Effect.fn('verdict notes changed files')(function* (input: { readonly cwd: string; readonly base: string }) {
  const result = yield* run({ cwd: input.cwd, args: ['diff', '--name-status', '-z', '--no-renames', input.base, 'HEAD'] })

  return result.exitCode === 0 ? parseStatus(result.stdout) : []
})

/** `git diff -U0 <base> HEAD -- <file>`: the skip markers the line added, minus the ones it removed. */
const skipCount = Effect.fn('verdict notes skip count')(function* (input: { readonly cwd: string; readonly base: string; readonly file: string }) {
  const result = yield* run({ cwd: input.cwd, args: ['diff', '-U0', input.base, 'HEAD', '--', input.file] })

  if (result.exitCode !== 0) return { added: 0, removed: 0 }
  let added = 0
  let removed = 0
  for (const line of result.stdout.split('\n')) {
    const marker = skipMarker.test(line)
    if (!marker) continue
    if (line.startsWith('+') && !line.startsWith('+++')) added += 1
    else if (line.startsWith('-') && !line.startsWith('---')) removed += 1
  }
  return { added, removed }
})

/** What every selected file read, listed or probed, as one membership test for a changed path. */
const coverage = (input: { readonly selected: ReadonlyArray<string>; readonly traces: TraceFile }) => {
  const touched = new Set<string>()
  const folders: Array<string> = []
  for (const file of input.selected) {
    const trace = input.traces.files[file]
    if (trace === undefined) continue
    for (const path of [...trace.read, ...trace.probed]) touched.add(path)
    for (const folder of trace.listed) folders.push(folder)
  }
  return (path: string) => touched.has(path) || folders.some(folder => folder === '.' || path === folder || path.startsWith(`${folder}/`))
}

const lineClause = (input: { readonly untested: ReadonlyArray<string> | null; readonly why?: string; readonly lock: Lock }) => {
  const names = (paths: ReadonlyArray<string>) => (paths.length <= 3 ? paths.join(', ') : `${paths.slice(0, 3).join(', ')} +${String(paths.length - 3)} more`)
  const head =
    input.untested === null
      ? `untested unknown (${input.why ?? 'no read trace'})`
      : input.untested.length === 0
        ? 'untested 0'
        : `untested ${String(input.untested.length)} (${names(input.untested)})`
  const skipped = input.lock.skipped.reduce((sum, file) => sum + file.added - file.removed, 0)
  const named = new Set([...input.lock.removed, ...input.lock.edited, ...input.lock.added, ...input.lock.skipped.map(file => file.file)])
  const quiet = input.lock.removed.length === 0 && input.lock.edited.length === 0 && input.lock.added.length === 0 && skipped <= 0
  if (quiet) return head
  const lock = `edited ${String(input.lock.edited.length)}, removed ${String(input.lock.removed.length)}, added ${String(input.lock.added.length)}, newly skipped ${String(Math.max(0, skipped))}`
  return `${head}; test lock: ${lock} (${names([...named])})`
}

export const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const base = flag(args, 'base')
  if (base === undefined) return yield* Effect.die('verdict-notes: --base <rev> is required (the landing reads the stack against it)')
  const cwd = path.resolve('.')
  const selectedPath = flag(args, 'selected')
  const selected =
    selectedPath === undefined
      ? null
      : (yield* fs.readFileString(selectedPath).pipe(Effect.orElseSucceed(() => '')))
          .split('\n')
          .map(line => line.trim())
          .filter(line => line !== '')
  const tracesPath = flag(args, 'reads')
  const traces = tracesPath === undefined ? Option.none<TraceFile>() : yield* readTraces(tracesPath)
  const changes = yield* changed({ cwd, base })
  const tests = changes.filter(change => testFile(change.path))
  const skipCounts = yield* Effect.forEach(
    tests.filter(change => change.status === 'A' || change.status === 'M'),
    change => skipCount({ cwd, base, file: change.path }).pipe(Effect.map(count => [change.path, count] as const)),
  )
  const skipped = skipCounts
    .filter(([, count]) => count.added - count.removed > 0)
    .map(([file, count]) => ({ file, added: count.added, removed: count.removed }))
  const lock: Lock = {
    edited: tests.filter(change => change.status === 'M').map(change => change.path),
    removed: tests.filter(change => change.status === 'D').map(change => change.path),
    added: tests.filter(change => change.status === 'A').map(change => change.path),
    skipped,
  }
  const why = selected === null ? 'the gate recorded no file list' : Option.isNone(traces) ? 'no read trace in the test map' : undefined
  const read = Option.isSome(traces) && selected !== null ? coverage({ selected, traces: traces.value }) : undefined
  const untested =
    read === undefined
      ? null
      : changes
          .filter(change => change.status !== 'D')
          .filter(change => !testFile(change.path))
          .filter(change => !read(change.path))
          .map(change => change.path)
          .sort()
  const notes: Notes = why === undefined ? { untested, lock } : { untested, why, lock }
  yield* Console.log(args.includes('--line') ? lineClause(notes) : JSON.stringify(notes))
})

if (import.meta.main) NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
