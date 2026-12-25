import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Array, Config, Duration, Effect, FileSystem, Option, Path, type PlatformError, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { BootTables } from './boot-tables.ts'
import { codeOf, commentOnly, commentOnlyCandidate } from './comment-only.ts'
import type { EntityTable, FileCoverage } from './function-carry.ts'
import { type Selection, TestSelectFailed, type TestSelection } from './contracts.ts'
import { JoinedOperations } from './joined-operations.ts'
import { LockfileImpact } from './lockfile-impact.ts'
import { MovedLiterals } from './moved-literals.ts'
import { ProgramReaders } from './program-readers.ts'
import { type Links, TrackedLinks } from './tracked-links.ts'
import { segmentPattern, treeGuardsIn } from './tree-guards.ts'
import { TsconfigScope } from './tsconfig-scope.ts'
import { type ProjectRecord, Records } from './vitest-record.ts'

export { type Selection, TestSelectFailed, type TestSelection }

/**
 * Which `unit` test files a change has to run, answered from Vitest's own record of the modules every test file loaded
 * (`experimental.recordDependencies`, on in `vitest.config.ts`) and refused when the record cannot carry the answer.
 *
 * Why the record: [verification/bench/test-select](../../../verification/bench/test-select/README.md) planted a regression in ten real commits and
 * scored five selectors against single-file-verified ground truth. Vitest's record caught all 8 catchable bugs with no
 * false-safe, picked a median of 116 files against the static walk's 296, and answered in under a second. The static walk
 * and `@astahmer/module-graph` added nothing over it, so this tool adds only the cases Vitest cannot see: a toolchain file
 * (or a module the unit project's config or global setup imports) that decides which files run, a file added, deleted or
 * renamed, a modified file no record names as a module, no record at all — and every unit test file the record does not
 * know, which always runs.
 *
 * Two things this tool does that a bare `vitest list --changed <base>` cannot:
 *
 * 1. **It reads the change from jj.** Vitest's default `git` provider runs `git diff` in the working copy, which a jj
 *    workspace does not have (`VITEST_GIT_COMMAND_FAILED`), so the change comes from `jj diff --summary --from <base>`
 *    (`git diff --name-status -z --no-renames` and `git ls-files -z --others` when the checkout has no `.jj`, because a
 *    git path is only a whole path with `-z`).
 * 2. **It compares the change itself to the record, rather than asking Vitest what moved since its last run.**
 *    `--sinceLastRun` compares the record's timestamps against the checkout's files, so any run — including the one this
 *    tool hands over — refreshes the record and the next selection of the same unlanded change answers nothing. The
 *    record the answer comes from is a list of modules per test file, so `select` reads it and matches the changed paths
 *    against those lists, which is the same rule Vitest applies to `--changed <base>` — with the change named by `base`.
 */

/** The cache directory `vitest.config.ts` pins, and the record inside it: `<cacheDir>/vitest/<hash>/dependencies.json`. */
const cacheDir = 'node_modules/.vitest'
const recordFile = 'dependencies.json'

/**
 * Where a checkout's record is read: `cacheDir`, or `LAND_TEST_RECORD` (relative to the checkout), a copy no Vitest run
 * writes. The lander names one, because its first tests run while the selection and the cache plan still read. Not a
 * `NOTRECODE_` name: those are part of every cached result's key, and the plan would then miss what the run stored.
 */
const recordDirectory = Effect.fn('test-select record directory')(function* (cwd: string) {
  const path = yield* Path.Path
  const named = yield* Effect.orElseSucceed(Config.NonEmptyString('LAND_TEST_RECORD'), () => cacheDir)

  return path.join(cwd, named)
})

/** The Vitest entry point this asks for the unit project's files, inside the checkout the record belongs to. */
const vitestBin = 'node_modules/vitest/vitest.mjs'

/** The only project the record can answer for: a `system` file spawns processes, and no record sees what a child loaded. */
const projectName = 'unit'

/** What the record knows about the `unit` project: per test file, the absolute paths of every module its last run loaded. */
type Recorded = ReadonlyMap<string, ReadonlySet<string>>

/**
 * Everything one record answers for the `unit` project: `files` is what each test file loaded, `inputs` the absolute
 * paths of the modules that decide which files run or what they load — the project's config files and its global setup,
 * with everything either one imports. An edit to an input is an edit to the toolchain, not to a module a test loaded.
 */
interface RecordedFiles {
  readonly files: Recorded
  readonly inputs: ReadonlySet<string>
}

/**
 * What one unit test file read without importing it, traced on main's full run (`tooling/vitest/trace-reads.ts`): the
 * checkout files it read, the folders it listed and the paths it probed, each relative to the checkout.
 */
const FileTrace = Schema.Struct({
  read: Schema.Array(Schema.String),
  listed: Schema.Array(Schema.String),
  /** The listed folders it walked to the bottom; the result cache's keys tell them apart, the selection does not. */
  walked: Schema.optionalKey(Schema.Array(Schema.String)),
  probed: Schema.Array(Schema.String),
  /** Nothing read out of the trace's sight: no child process over the checkout, no bundler, and the file passed. */
  complete: Schema.optionalKey(Schema.Boolean),
})
export type FileTrace = typeof FileTrace.Type

/** `reads.json`, the merged trace main-check keeps beside Vitest's record (`tooling/land-shard/shard-unit.ts --record`). */
const TraceFile = Schema.Struct({ version: Schema.Literal(1), files: Schema.Record(Schema.String, FileTrace) })

/** One file of `node_modules/.vitest/reads/`, as a traced run writes it before the merge. */
const TracedFile = Schema.Struct({ file: Schema.String, ...FileTrace.fields })

/** Per traced path, the unit files that read it, listed it (a folder) or probed it. */
interface Traces {
  readonly read: ReadonlyMap<string, ReadonlySet<string>>
  readonly listed: ReadonlyMap<string, ReadonlySet<string>>
  readonly probed: ReadonlyMap<string, ReadonlySet<string>>
  /** The unit files that went through a link nobody can follow: what they read is unknown, so every change selects them. */
  readonly unplaced: ReadonlySet<string>
  /** The unit files whose trace names everything they read (`FileTrace.complete`). */
  readonly complete: ReadonlySet<string>
  /** Every unit file with a trace. */
  readonly files: ReadonlySet<string>
}

const traceFile = 'reads.json'
const traceFolder = 'reads'

const folderOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.')

/**
 * The traces of every unit file, inverted: per path, who read, listed or probed it. A path through a tracked symlink is
 * indexed as the file behind it too, because that is the path a change names.
 */
const indexTraces = (files: ReadonlyArray<readonly [string, typeof FileTrace.Type]>, links: Links): Traces => {
  const read = new Map<string, Set<string>>()
  const listed = new Map<string, Set<string>>()
  const probed = new Map<string, Set<string>>()
  const add = (index: Map<string, Set<string>>, path: string, file: string) => {
    const readers = index.get(path) ?? new Set<string>()
    readers.add(file)
    index.set(path, readers)
  }
  const unplaced = new Set<string>()
  for (const [file, trace] of files) {
    for (const [index, named] of [
      [read, trace.read],
      [listed, trace.listed],
      [probed, trace.probed],
    ] as const) {
      for (const path of named) add(index, path, file)
      const behind = TrackedLinks.behind(links, named)
      if (behind === undefined) unplaced.add(file)
      else if (behind.followed.length > 0) for (const path of behind.paths) add(index, path, file)
    }
  }
  const complete = new Set(files.flatMap(([file, trace]) => (trace.complete === true ? [file] : [])))
  return { read, listed, probed, unplaced, complete, files: new Set(files.map(([file]) => file)) }
}

/** The traces of the texts given: a merged `reads.json`, or the per-file traces of an unmerged run; `none` when none decodes. */
const foldTraces = (input: {
  readonly merged: Option.Option<string>
  readonly files: ReadonlyArray<string>
  readonly links?: Links
}): Option.Option<Traces> => {
  const links = input.links ?? new Map<string, string | undefined>()
  const merged = Option.flatMap(input.merged, Schema.decodeUnknownOption(Schema.fromJsonString(TraceFile)))
  if (Option.isSome(merged)) return Option.some(indexTraces(Object.entries(merged.value.files), links))
  const files = input.files.flatMap(text => Option.toArray(Schema.decodeUnknownOption(Schema.fromJsonString(TracedFile))(text)))
  return files.length === 0
    ? Option.none()
    : Option.some(
        indexTraces(
          files.map(trace => [trace.file, trace] as const),
          links,
        ),
      )
}

/**
 * What every unit test file read without importing it, as this checkout traced it: `reads.json` when main-check left one,
 * else the files a traced run wrote. `none` when no traced run left anything, which is a checkout whose reads nothing can
 * vouch for.
 */
export const traceOf = Effect.fn('test-select traces')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(TraceFile))
  const merged = yield* Effect.option(fs.readFileString(path.join(yield* recordDirectory(cwd), traceFile)))
  if (Option.isSome(merged)) return Option.map(decode(merged.value), decoded => new Map(Object.entries(decoded.files)))
  const folder = path.join(yield* recordDirectory(cwd), traceFolder)
  const entries = yield* Effect.orElseSucceed(fs.readDirectory(folder), () => [])
  const own = Schema.decodeUnknownOption(Schema.fromJsonString(TracedFile))
  const texts = yield* Effect.forEach(entries, entry => Effect.option(fs.readFileString(path.join(folder, entry))), { concurrency: 32 })

  const files = new Map<string, FileTrace>()
  for (const text of texts.flatMap(Option.toArray)) {
    const decoded = own(text)
    if (Option.isNone(decoded)) continue
    const { file, ...trace } = decoded.value
    files.set(file, trace)
  }
  return files.size === 0 ? Option.none<Map<string, FileTrace>>() : Option.some(files)
})

/**
 * What each unit test file executed on main's recording run (`tooling/vitest/trace-coverage.ts`): per module it loaded,
 * the hash of its text and the functions it called. `coverage.json` is the merged form main-check keeps beside the record;
 * `coverage/` holds the per-file output of an unmerged run.
 */
const coverageFile = 'coverage.json'
const coverageFolder = 'coverage'
const ModuleRecord = Schema.Union([
  Schema.Struct({
    blob: Schema.String,
    skeleton: Schema.String,
    called: Schema.Record(Schema.String, Schema.String),
    bindings: Schema.Record(Schema.String, Schema.String),
    loads: Schema.Array(Schema.String),
  }),
  Schema.Struct({ blob: Schema.String, opaque: Schema.String }),
])
const CoveredFile = Schema.Struct({ file: Schema.String, passed: Schema.Boolean, modules: Schema.Record(Schema.String, ModuleRecord) })
/** The merged form (tooling/land-shard/shard-record.ts): every distinct module record once, each file naming its own by index. */
const CoverageFile = Schema.Struct({
  version: Schema.Literal(1),
  modules: Schema.Array(Schema.Tuple([Schema.String, ModuleRecord])),
  files: Schema.Record(Schema.String, Schema.Struct({ passed: Schema.Boolean, modules: Schema.Array(Schema.Number) })),
})

/** Each file of a merged `coverage.json` with its module records looked up; `none` when an index names no record. */
const unfoldCoverage = (merged: typeof CoverageFile.Type): Option.Option<ReadonlyMap<string, FileCoverage>> => {
  const files = new Map<string, FileCoverage>()
  for (const [file, row] of Object.entries(merged.files)) {
    const modules: Record<string, typeof ModuleRecord.Type> = {}
    for (const index of row.modules) {
      const entry = merged.modules[index]
      if (entry === undefined) return Option.none()
      modules[entry[0]] = entry[1]
    }
    files.set(file, { file, passed: row.passed, modules })
  }
  return Option.some(files)
}

/** The merged coverage a directory holds; `none` when it holds none a decoder accepts. */
const coverageIn = Effect.fn('test-select merged coverage')(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const merged = yield* Effect.option(fs.readFileString(path.join(directory, coverageFile)))

  return Option.flatMap(Option.flatMap(merged, Schema.decodeUnknownOption(Schema.fromJsonString(CoverageFile))), unfoldCoverage)
})

/** Per unit test file, its recorded coverage; `none` when no recording run left any. */
const coverageOf = Effect.fn('test-select coverage')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const merged = yield* coverageIn(yield* recordDirectory(cwd))
  if (Option.isSome(merged)) return merged
  const folder = path.join(yield* recordDirectory(cwd), coverageFolder)
  const entries = yield* Effect.orElseSucceed(fs.readDirectory(folder), () => [])
  const own = Schema.decodeUnknownOption(Schema.fromJsonString(CoveredFile))
  const texts = yield* Effect.forEach(entries, entry => Effect.option(fs.readFileString(path.join(folder, entry))), { concurrency: 32 })

  const files = new Map<string, FileCoverage>()
  for (const text of texts.flatMap(Option.toArray)) Option.map(own(text), decoded => files.set(decoded.file, decoded))
  return files.size === 0 ? Option.none<ReadonlyMap<string, FileCoverage>>() : Option.some<ReadonlyMap<string, FileCoverage>>(files)
})

/**
 * The selected files whose recorded pass still holds at head (`carries`), from the ones only an import selected: a file
 * that a rule other than `imports` reached (its own edit, a trace, a mark, a table, a guard) keeps every reason it has.
 * Every module the candidates observed is read at head once. The parser is loaded here and not at boot: it is a native
 * addon, and a server or CLI that never selects tests must start without it. Where it cannot load, nothing is carried and
 * every selected file runs.
 */
const carriedOf = Effect.fn('test-select carry')(function* (input: {
  readonly why: ReadonlyMap<string, ReadonlyArray<string>>
  readonly coverage: ReadonlyMap<string, FileCoverage>
  readonly after: (file: string) => Effect.Effect<Option.Option<string>, never, Reads>
}) {
  const candidates = [...input.why].flatMap(([file, reasons]) => {
    const coverage = input.coverage.get(file)
    if (coverage === undefined || !coverage.passed || reasons.length === 0 || !reasons.every(reason => reason.startsWith('imports '))) return []
    return [{ file, coverage }]
  })
  if (candidates.length === 0) return []
  const loaded = yield* Effect.option(Effect.tryPromise(() => import('./function-carry.ts')))
  if (Option.isNone(loaded)) return []
  const { FunctionCarry } = loaded.value
  const parser = yield* Effect.promise(FunctionCarry.loadParser)
  const paths = [...new Set(candidates.flatMap(candidate => Object.keys(candidate.coverage.modules)))]
  const texts = new Map<string, string>()
  yield* Effect.forEach(paths, file => Effect.map(input.after(file), text => Option.map(text, value => texts.set(file, value))), {
    concurrency: 32,
    discard: true,
  })

  const tables = new Map<string, EntityTable | undefined>()
  const table = (file: string, text: string) => {
    if (!tables.has(file)) tables.set(file, FunctionCarry.entityTable(parser, file, text))
    return tables.get(file)
  }
  return candidates
    .filter(candidate => FunctionCarry.carries({ coverage: candidate.coverage, head: file => texts.get(file), table }))
    .map(candidate => candidate.file)
})

/** The symlinks the checkout tracks, as its VCS names them. */
const trackedLinks = Effect.fn('test-select tracked links')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const jj = yield* fs.exists(path.join(cwd, '.jj'))
  const [command, args] = jj
    ? ['jj', ['--no-pager', '--color=never', '--ignore-working-copy', 'file', 'list', '-T', 'if(file_type == "symlink", path ++ "\\0")']]
    : ['git', ['ls-files', '-s', '-z']]
  const result = yield* runCommand({ command, args, cwd, timeout: '60 seconds' })
  if (result.code !== 0 || result.timedOut)
    return yield* new TestSelectFailed({
      message: `\`${command}\` could not list the tracked symlinks: ${result.stderr.trim() || `exit ${result.code}`}`,
      hint: `Run \`${command} status\` in this checkout, then \`node --run test:select\` again.`,
    })
  const entries = result.stdout.split('\0').filter(entry => entry !== '')

  return jj ? entries : entries.filter(entry => entry.startsWith('120000 ')).map(entry => entry.slice(entry.indexOf('\t') + 1))
})

/** The traces in the pinned cache directory, inverted to "which unit files touched this path". */
const tracedReads = Effect.fn('test-select read traces')(function* (cwd: string) {
  const files = yield* traceOf(cwd)
  if (Option.isNone(files)) return Option.none<Traces>()
  const links = yield* TrackedLinks.read({ cwd, tracked: yield* trackedLinks(cwd) })

  return Option.some(indexTraces([...files.value], links))
})

/**
 * The unit files a changed path reaches through what they read rather than import. A modified file reaches its readers.
 * An added file reaches whoever probed its exact path, and whoever listed a folder above it up to the nearest one that
 * surely existed: that listing changes, and so does every listing of a folder the addition creates (a listed folder
 * that did not exist failed and now succeeds). A traced call does not prove its folder existed — a failed probe is
 * traced too — so only the record, the unit files and the change's own paths do. A deleted file reaches its readers, its probers and the
 * listers of its folder.
 */
const tracedReaders = (input: { readonly traces: Traces; readonly change: Change; readonly existed: (folder: string) => boolean }) => {
  const readers = new Set<string>()
  const take = (index: ReadonlyMap<string, ReadonlySet<string>>, path: string) => {
    for (const file of index.get(path) ?? []) readers.add(file)
  }
  const path = input.change.path
  take(input.traces.read, path)
  if (input.change.status === 'A') {
    take(input.traces.probed, path)
    for (let folder = folderOf(path); ; folder = folderOf(folder)) {
      take(input.traces.listed, folder)
      if (folder === '.' || input.existed(folder)) break
    }
  }
  if (input.change.status === 'D') {
    take(input.traces.probed, path)
    take(input.traces.listed, folderOf(path))
  }
  return readers
}

/** The unit files that read, listed or probed a path under one that changed itself: a symlink that moved, or a file that was a folder. */
const throughChanged = (input: { readonly traces: Traces; readonly changes: ReadonlyArray<Change> }) => {
  const changed = new Set(input.changes.map(change => change.path))
  const readers = new Map<string, Set<string>>()
  for (const index of [input.traces.read, input.traces.listed, input.traces.probed])
    for (const [path, files] of index)
      for (let folder = folderOf(path); folder !== '.' && folder !== ''; folder = folderOf(folder)) {
        if (!changed.has(folder)) continue
        const through = readers.get(folder) ?? new Set<string>()
        for (const file of files) through.add(file)
        readers.set(folder, through)
      }
  return readers
}

/** A changed path and the VCS status letter: `A` added, `D` deleted, `M` modified, `R` renamed. */
interface Change {
  readonly path: string
  readonly status: string
}

/** What the selector reads with: the checkout's files and the VCS that names the change. */
type Reads = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

interface CommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

/** A whole repository's `jj diff --summary` fits; past this, the parsed answer would be wrong anyway. */
const maxOutputBytes = 32 * 1024 * 1024

/** One child process, bounded by a timeout; a timeout kills it and reports `timedOut`, never a code of 0. */
const runCommand = (input: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env?: Record<string, string | undefined> | undefined
  readonly timeout: Duration.Input
}) =>
  captureProcess({ command: input.command, args: input.args, cwd: input.cwd, env: input.env, timeout: input.timeout, maxBytes: maxOutputBytes }).pipe(
    Effect.map((captured): CommandResult => ({ code: captured.exitCode ?? -1, stdout: captured.stdout, stderr: captured.stderr, timedOut: captured.timedOut })),
    Effect.catchTag('OutputCut', error =>
      Effect.fail(
        new TestSelectFailed({
          message: error.message,
          hint: 'A part of the change would be missing from the selection: name a nearer `--base`, or run the unit project whole.',
        }),
      ),
    ),
    Effect.catchTag('PlatformError', error =>
      Effect.fail(
        new TestSelectFailed({
          message: `Could not start \`${input.command}\`: ${error.message}`,
          hint: 'Check that the tool is installed and on PATH, then run `node --run test:select` again.',
        }),
      ),
    ),
  )

/** `R {old => new}` when the paths share a prefix, `R old => new` when they do not: `[source, target]`. */
const renamed = (named: string): readonly [string, string] => {
  const braces = /\{(.*) => (.*)\}/.exec(named)
  if (braces !== null) return [named.replace(braces[0], braces[1] ?? ''), named.replace(braces[0], braces[2] ?? '')]
  const arrow = named.indexOf(' => ')
  return arrow === -1 ? [named, named] : [named.slice(0, arrow), named.slice(arrow + 4)]
}

/**
 * The change `jj diff --summary` prints: one status letter and a path per line, with a rename naming both paths. A
 * rename is answered as what it is to the tree — the deletion of its source and the addition of its target, as `git diff
 * --no-renames` names it: a record that read the source says nothing about what the destination loads, and every file
 * that still imports the source breaks.
 */
const parseJj = (output: string): ReadonlyArray<Change> =>
  output
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .flatMap(line => {
      const [code = '', ...rest] = line.split(/[\s\t]+/)
      const status = code.charAt(0)
      const named = rest.join(' ')
      if (named === '' || !'AMDR'.includes(status)) return []
      if (status !== 'R') return [{ path: named, status }]
      const [source, target] = renamed(named)
      return [
        { path: source, status: 'D' },
        { path: target, status: 'A' },
      ]
    })

/**
 * The change `git diff --name-status -z --no-renames` prints: a status field, then a path field, each terminated by a
 * NUL. `-z` is what makes a name with a space in it one path instead of two fields of a line, and `--no-renames` is what
 * keeps a rename out of the answer: it arrives as the addition and the deletion it is, so the addition rule sees it.
 */
const parseGit = (output: string): ReadonlyArray<Change> => {
  const fields = output.split('\0')
  const changes: Array<Change> = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const named = fields[index + 1] ?? ''
    if (named === '') continue
    const code = (fields[index] ?? '').charAt(0)
    // A modification and a typechange are both a path whose content a record can still answer for; anything else is a
    // path the tree gained, which no record can.
    changes.push({ path: named, status: code === 'D' ? 'D' : code === 'M' || code === 'T' ? 'M' : 'A' })
  }
  return changes
}

/** `git ls-files -z --others --exclude-standard`: every file the change created and no commit holds, one NUL each. */
const parseUntracked = (output: string): ReadonlyArray<Change> =>
  output
    .split('\0')
    .filter(name => name !== '')
    .map(path => ({ path, status: 'A' }))

/** One command that names part of the change, and the reader of its output. */
interface ChangeCommand {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly decode: (stdout: string) => ReadonlyArray<Change>
}

/**
 * The files a change touched, as the VCS names them. The status letter is what the added/deleted/renamed rules need,
 * which is why this reads jj's `--summary` rather than `--name-only`: the same one process, with the letter in front of
 * the path. A git checkout needs two commands, because `git diff` cannot see a file no commit holds.
 */
const changed = Effect.fn('project-checks changed')(function* (input: { readonly cwd: string; readonly base: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const commands: ReadonlyArray<ChangeCommand> = (yield* fs.exists(path.join(input.cwd, '.jj')))
    ? [{ command: 'jj', args: ['--no-pager', '--color=never', 'diff', '--summary', '--from', input.base], decode: parseJj }]
    : [
        { command: 'git', args: ['diff', '--name-status', '-z', '--no-renames', input.base, '--'], decode: parseGit },
        { command: 'git', args: ['ls-files', '-z', '--others', '--exclude-standard'], decode: parseUntracked },
      ]
  // In order, and the first one that cannot name the change is the answer: a later command would only name a
  // different failure. `Effect.forEach` runs these sequentially and stops at the first error.
  const outputs = yield* Effect.forEach(commands, ({ command, args, decode }) =>
    Effect.gen(function* () {
      const result = yield* runCommand({ command, args, cwd: input.cwd, timeout: '60 seconds' })
      const spelled = [command, ...args].join(' ')
      if (result.code !== 0 || result.timedOut)
        return yield* new TestSelectFailed({
          message: `\`${spelled}\` could not name the change: ${result.stderr.trim() || `exit ${result.code}`}`,
          hint: `Run \`${spelled}\` in this checkout; \`--base\` must name a revision the VCS knows (for example \`@-\`, \`origin/main\` or \`HEAD\`).`,
        })

      return decode(result.stdout)
    }),
  )

  return outputs.flat()
})

/**
 * Whether a file decides which files run, or what a test file loads, rather than being loaded by one: editing it forces
 * the whole project. The list is the recipe's — the lockfile, the TypeScript and Node version pins, the runner config and
 * the vitest tooling; a manifest is one too unless `inertManifest` proves the edit cannot move a module. Growing it costs
 * precision, never correctness.
 */
const toolchain = (path: string): boolean =>
  path === 'vitest.config.ts' ||
  path === 'pnpm-lock.yaml' ||
  path === 'pnpm-workspace.yaml' ||
  path === '.node-version' ||
  TsconfigScope.isTsconfig(path) ||
  path.startsWith('tooling/vitest/')

const manifest = (path: string) => path === 'package.json' || path.endsWith('/package.json')

/**
 * The manifest fields that cannot change what a test file resolves or loads. A dependency field is here because the
 * lockfile is not in the change: a dependency edit the lockfile does not carry fails `pnpm install --frozen-lockfile`
 * before any test runs. `type`, `imports`, `exports`, `main`, the `pnpm` settings and every plugin declaration are not:
 * they move modules or contributions, so an edit there is still the toolchain.
 */
const inertFields: ReadonlySet<string> = new Set([
  'scripts',
  'description',
  'keywords',
  'version',
  'author',
  'contributors',
  'license',
  'repository',
  'homepage',
  'bugs',
  'funding',
  'files',
  'publishConfig',
  'private',
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
])

const Manifest = Schema.Record(Schema.String, Schema.Unknown)
type Manifest = typeof Manifest.Type
const ManifestJson = Schema.fromJsonString(Manifest)

/**
 * The fields a modified manifest changed, when every one of them is in `inertFields`; `none` when one is not, or when a
 * side cannot be read.
 */
const inertManifest = (before: Option.Option<string>, after: Option.Option<string>): Option.Option<ReadonlyArray<string>> => {
  const decode = (text: Option.Option<string>) => Option.flatMap(text, Schema.decodeUnknownOption(ManifestJson))
  const [left, right] = [decode(before), decode(after)]
  if (Option.isNone(left) || Option.isNone(right)) return Option.none()
  const keys = [...new Set([...Object.keys(left.value), ...Object.keys(right.value)])]
  const moved = keys.filter(key => JSON.stringify(left.value[key]) !== JSON.stringify(right.value[key]))
  return moved.every(key => inertFields.has(key) || (key === 'exports' && additive({ before: left.value, after: right.value })))
    ? Option.some(moved)
    : Option.none()
}

const ExportMap = Schema.Record(Schema.String, Schema.Unknown)

/**
 * Whether an `exports` map only gained entries: every specifier the base resolved resolves to the same target, so no
 * loaded module moves, and the new entry's target is an added module the folder rule answers for.
 */
const additive = (manifests: { readonly before: Manifest; readonly after: Manifest }): boolean => {
  const [left, right] = [Schema.decodeUnknownOption(ExportMap)(manifests.before['exports']), Schema.decodeUnknownOption(ExportMap)(manifests.after['exports'])]
  if (Option.isNone(left) || Option.isNone(right)) return false
  return Object.entries(left.value).every(([key, value]) => JSON.stringify(right.value[key]) === JSON.stringify(value))
}

/**
 * The files a manifest's `exports` pointed at and no longer does, by path from the manifest's folder, when that is all it
 * moved beside `inertFields`: a module that is not edited resolved such a specifier to that file, so only its loaders can
 * tell. `none` when another field moved, or an entry is a pattern or a set of conditions.
 */
const retargeted = (before: Option.Option<string>, after: Option.Option<string>): Option.Option<ReadonlyArray<string>> => {
  const decode = (text: Option.Option<string>) => Option.flatMap(text, Schema.decodeUnknownOption(ManifestJson))
  const [left, right] = [decode(before), decode(after)]
  if (Option.isNone(left) || Option.isNone(right)) return Option.none()
  const keys = new Set([...Object.keys(left.value), ...Object.keys(right.value)])
  if ([...keys].some(key => key !== 'exports' && !inertFields.has(key) && JSON.stringify(left.value[key]) !== JSON.stringify(right.value[key])))
    return Option.none()
  const [was, is] = [Schema.decodeUnknownOption(ExportMap)(left.value['exports']), Schema.decodeUnknownOption(ExportMap)(right.value['exports'])]
  if (Option.isNone(was) || Option.isNone(is)) return Option.none()
  const moved = Object.entries(was.value).filter(([key, target]) => JSON.stringify(is.value[key]) !== JSON.stringify(target))
  const targets = moved.flatMap(([key, target]) => (typeof target === 'string' && !key.includes('*') ? [target.replace(/^\.\//u, '')] : []))
  return targets.length === moved.length ? Option.some(targets) : Option.none()
}

/**
 * Where a module that reads the checkout's own files finds it: relative to itself or to the working directory. A module
 * that names an image or a folder without either reads a user's or a scratch home, never this tree — measured on
 * 2026-12-06's record, requiring it cut the files naming an image from 816 to 13 and a plan folder from 1 195 to 37.
 */
const readsCheckout = /import\.meta\.(url|dirname|filename)|process\.cwd\(\)/u

/** A script a module names relative to itself is one of the checkout, also when a helper it hands the path to finds the tree. */
const relativeScript = /['"`]\.{1,2}\/[^'"`\n]+\.(?:sh|bash|zsh|py|pl)['"`]/u
const namesCheckout = (text: string) => readsCheckout.test(text) || relativeScript.test(text)

const literal = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u')

/**
 * A reader mark: every pattern must match one source. Paths no module imports, whose readers name where they live (an
 * image, a plan or research note, `VISION.md`, a manifest's inert fields), are answered with the unit files whose own
 * source, or a repository module they loaded, carries a mark — the extension, folder or name a reader has to spell to find
 * the file, beside `readsCheckout` — rather than with the whole project.
 */
type Mark = ReadonlyArray<RegExp>

const genericNames: ReadonlySet<string> = new Set(['README.md', 'index.md', 'SKILL.md', 'CHANGELOG.md'])

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/**
 * Where a reader finds a note's folder: the top folder alone when the note sits one level down (`'docs'`), else an ancestor
 * of at least two segments, written as a path (`apps/web`, `.agents/skills`) or as `path.join` arguments (`'apps', 'web'`).
 * One word such as `'web'` or `'apps'` is in too many modules to mark anything. A root note has no folder: `none`.
 */
const folderMark = (path: string): Option.Option<RegExp> => {
  const folders = path.split('/').slice(0, -1).map(escaped)
  if (folders.length === 0) return Option.none()
  if (folders.length === 1) return Option.some(new RegExp(`['"\`/]${folders[0]}['"\`/]`, 'u'))
  const ancestors = folders.slice(1).map((_, index) => folders.slice(0, index + 2))
  const spelled = ancestors.flatMap(segments => [segments.join('/'), segments.join(`['"\`]\\s*,\\s*['"\`]`)])
  return Option.some(new RegExp(spelled.join('|'), 'u'))
}

/** Any one of a path's folders as a path segment: with a generic name, `README.md` and `'plugins'` spelled together. */
const segmentMark = (path: string): ReadonlyArray<RegExp> => {
  const folders = path.split('/').slice(0, -1).map(escaped)
  return folders.length === 0 ? [] : [new RegExp(`['"\`/](${folders.join('|')})['"\`/]`, 'u')]
}

const readerMarks = (path: string, fields: ReadonlyArray<string> = []): ReadonlyArray<Mark> => {
  const base = path.slice(path.lastIndexOf('/') + 1)
  // A name every folder has (`README.md`) is spelled by readers of other folders' copies: only the folder marks it.
  const named: ReadonlyArray<Mark> = genericNames.has(base) ? [] : [[literal(base), readsCheckout]]
  if (/^plans\/.+\.md$/u.test(path)) return [[/['"`]plans[/'"`]/u, readsCheckout], ...named]
  if (/^docs\/research\/.+\.md$/u.test(path)) return [[/docs\/research|['"`]research['"`]/u, readsCheckout], ...named]
  if (path === 'VISION.md') return named
  // Any other note is read only by a check that spells Markdown, finds the tree and names one of the note's folders
  // (docs, agents-md, skills checks). Without the folder, `plugins/plugin-manager/src/whats-new.ts`, which lists
  // `docs/catalog/changes/*.md` and loads in every runtime test, put 623 unit files behind any README, skill or design
  // note on 2026-12-08. A note at the root has no folder: every Markdown reader runs. A generic name (`README.md`) is
  // also read by a check that spells that name and any one of its folders (every plugin's README).
  if (path.endsWith('.md')) {
    const folder = folderMark(path)
    if (Option.isNone(folder)) return [[/\.md\b/u, readsCheckout]]
    const generic: ReadonlyArray<Mark> = genericNames.has(base) ? [[literal(base), readsCheckout, ...segmentMark(path)]] : []
    return [[/\.md\b/u, readsCheckout, folder.value], ...generic, ...named]
  }
  // Tables a check reads by name, never imports: a plugin's feature list, a ratchet's caps, the scene index, a generated
  // table no unit test loads. 2026-12-06 sent 14 landings to the whole project for these alone.
  if (base === 'features.json' || base === 'caps.json' || path === 'packages/ui-scenes/index.json' || base.endsWith('.gen.ts'))
    return [[literal(base === 'index.json' ? 'ui-scenes' : base), readsCheckout]]
  if (manifest(path) && fields.length > 0) return [[/package\.json/u, new RegExp(`\\b(${fields.join('|')})\\b`, 'u'), readsCheckout]]
  return []
}

/** The one file that decides which test files the `unit` project collects: `vitest.config.ts` reads it. */
const quarantinePath = 'tooling/quarantine/quarantine.json'

/**
 * Inputs of the runner that decide neither which files it collects nor what a file loads: the heavy queue's admission,
 * and the leak check's setup with the modules it imports. They run in vitest's main process, never in a test's worker.
 * Every selected file runs through them, so a broken one turns any selection red; what else can notice an edit is their
 * own tests, their importers and the files that read them. Named one by one, each with its tests' folder: any other
 * config or setup input keeps the whole project.
 */
const runnerInputs: ReadonlyMap<string, string> = new Map([
  ['tooling/heavy-queue/admit.ts', 'tooling/heavy-queue/test/'],
  ['tooling/test-leaks/global.ts', 'tooling/test-leaks/test/'],
  ['tooling/test-leaks/leaks.ts', 'tooling/test-leaks/test/'],
  ['tooling/test-leaks/run-processes.ts', 'tooling/test-leaks/test/'],
  ['tooling/test-leaks/run-root.ts', 'tooling/test-leaks/test/'],
  ['packages/host/src/contracts.ts', 'packages/host/test/'],
  ['packages/host/src/host.ts', 'packages/host/test/'],
  ['packages/host/src/node.ts', 'packages/host/test/'],
  ['packages/host/src/test-owner.ts', 'packages/host/test/'],
])

const QuarantineList = Schema.Struct({ entries: Schema.Array(Schema.Struct({ file: Schema.String })) })

/** The test files a quarantine list names, or `none` when the text is not that shape (a broken edit answers nothing). */
const quarantineFiles = (text: string): Option.Option<ReadonlyArray<string>> =>
  Option.map(Schema.decodeUnknownOption(Schema.fromJsonString(QuarantineList))(text), decoded => [...new Set(decoded.entries.map(entry => entry.file))].sort())

/**
 * What a `tooling/quarantine/quarantine.json` edit moves: the test files it released back into the `unit` project (they
 * must run) and the ones it quarantined (they leave it, so the quarantine job runs them and no gate does). `none` when
 * either side cannot be read, which is the toolchain answer: a list nobody can parse changes nothing anyone can name.
 */
const quarantineReleased = (input: {
  readonly before: Option.Option<string>
  readonly after: Option.Option<string>
}): Option.Option<{ readonly released: ReadonlyArray<string>; readonly quarantined: ReadonlyArray<string> }> => {
  const [left, right] = [quarantineFiles(Option.getOrElse(input.before, () => '')), quarantineFiles(Option.getOrElse(input.after, () => ''))]
  if (Option.isNone(left) || Option.isNone(right)) return Option.none()
  return Option.some({
    released: left.value.filter(file => !right.value.includes(file)),
    quarantined: right.value.filter(file => !left.value.includes(file)),
  })
}

/**
 * A picture or a capture stamp: what the capture-freshness check compares, and nothing a unit test imports. The owner's
 * rule (2026-12-07): a PNG or a stamp selects only that check.
 */
const captureInput = (path: string) =>
  /\.(png|jpe?g|webp|gif|avif)$/iu.test(path) || path === 'apps/web/artifacts/capture-stamps.json' || path.startsWith('apps/web/artifacts/capture-stamps/')

const captureReaderPatterns = ['tooling/capture-freshness/test/*.test.ts'].map(segmentPattern)

/**
 * The web UI's production bundle: two unit files build it and read the modules Vite rendered
 * (`apps/web/test/bundle-budget.test.ts` measures the page's gzip budgets, `apps/web/test/scenes-production.test.ts`
 * proves no chunk holds the scene tooling or the viewer). Vite reads the page sources; the test process never imports a
 * view, a shell component or a plugin's `ui/scenes.ts`, so no record can name these files for such a change. A change to
 * those sources selects both, and nothing else does: as tree guards they cost the landed gate 43 recorded seconds on
 * every landing (`results.json`, 84acee08) before the pushed main's whole unit project runs them again.
 */
const webBuildTests: ReadonlySet<string> = new Set(['apps/web/test/bundle-budget.test.ts', 'apps/web/test/scenes-production.test.ts'])

/** The sources Vite resolves into the app or the scene viewer: every one of them is an input of the bundle checks. */
const webBuildInputs: ReadonlyArray<RegExp> = [
  /^apps\/web\/src\//u,
  /^apps\/web\/sandbox\//u,
  /^apps\/web\/index\.html$/u,
  /^packages\/ui-scenes\//u,
  /^plugins\/[^/]+\/ui\/scenes\.ts$/u,
]

const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

/**
 * Whether a root manifest edit reaches the toolchain (owner, 2026-12-07): pnpm itself (`packageManager`), or a
 * dependency entry of Vitest, Vite, TypeScript, tsrs or pnpm added, removed or moved. Anything else in the root manifest
 * selects the root package's consumers. A side that does not decode is the toolchain.
 */
const toolchainManifest = (before: Option.Option<string>, after: Option.Option<string>): boolean => {
  const decode = (text: Option.Option<string>) => Option.flatMap(text, Schema.decodeUnknownOption(ManifestJson))
  const [left, right] = [decode(before), decode(after)]
  if (Option.isNone(left) || Option.isNone(right)) return true
  if (JSON.stringify(left.value['packageManager']) !== JSON.stringify(right.value['packageManager'])) return true
  const entries = (manifest: Manifest, field: string) =>
    Option.getOrElse(Schema.decodeUnknownOption(ExportMap)(manifest[field]), (): typeof ExportMap.Type => ({}))
  return dependencyFields.some(field => {
    const [was, is] = [entries(left.value, field), entries(right.value, field)]
    return [...new Set([...Object.keys(was), ...Object.keys(is)])].some(
      name => JSON.stringify(was[name]) !== JSON.stringify(is[name]) && LockfileImpact.toolchain(name),
    )
  })
}

/**
 * Whether a `pnpm-workspace.yaml` edit only moves `catalog:` entries of packages outside the toolchain. A catalog version
 * moves nothing until the lockfile carries it (a frozen install refuses it otherwise), and the lockfile's own rule
 * answers that; every other key (the package globs, settings, overrides, patches) decides what is installed.
 */
const catalogOnly = (before: Option.Option<string>, after: Option.Option<string>): boolean => {
  if (Option.isNone(before) || Option.isNone(after)) return false
  const lines = (text: string) => {
    let section = ''
    return text.split('\n').map(line => {
      if (/^\S/u.test(line)) section = line.replace(/:.*$/u, '')
      return `${section}\t${line}`
    })
  }
  const [was, is] = [lines(before.value), lines(after.value)]
  const moved = [...was.filter(line => !is.includes(line)), ...is.filter(line => !was.includes(line))]
  return moved.every(line => {
    const [section = '', text = ''] = line.split('\t')
    const name = text.trim().replace(/^['"]?([^'":]+)['"]?:.*$/u, '$1')
    return section === 'catalog' && text.startsWith(' ') && !LockfileImpact.toolchain(name)
  })
}

/** An added or deleted root manifest: the workspace itself appears or goes, which nothing narrower can answer. */
const addedRootManifest = (path: string, changes: ReadonlyArray<Change>) =>
  path === 'package.json' && changes.some(change => change.path === path && change.status !== 'M')

/** The trace counts only beside a record: without one, nothing says which unit files exist to read anything. */
const traceable = (traces: Option.Option<Traces>, records: Option.Option<RecordedFiles>) => (Option.isSome(records) ? traces : Option.none<Traces>())

/**
 * The rows whose reads are known too. A row without a trace names what the file loads and says nothing of the data it
 * reads, so an edit of that data would leave the file out: it counts as unrecorded, and runs. The gate that first runs a
 * new test records both (`tooling/test-select/merge-record.ts`).
 */
const withReads = (input: { readonly records: Recorded; readonly traces: Option.Option<Traces> }): Recorded =>
  Option.match(input.traces, {
    onNone: () => input.records,
    onSome: ({ files }) => new Map([...input.records].filter(([file]) => files.has(file))),
  })

/**
 * The folders that surely existed at the base: those holding a recorded module, a unit test file or a modified or
 * deleted path. An added file changes the listing of every folder above it up to the nearest one.
 */
const folders = (input: {
  readonly records: RecordedFiles
  readonly universe: ReadonlyArray<string>
  readonly root: string
  readonly changes: ReadonlyArray<Change>
}) => {
  const known = new Set<string>(['.'])
  const add = (path: string) => {
    for (let folder = folderOf(path); !known.has(folder); folder = folderOf(folder)) known.add(folder)
  }
  const prefix = `${input.root.replace(/\/+$/u, '')}/`
  const seen = new Set<string>()
  for (const loaded of input.records.files.values()) {
    for (const module of loaded) {
      if (seen.has(module)) continue
      seen.add(module)
      if (module.startsWith(prefix)) add(module.slice(prefix.length))
    }
  }
  for (const file of input.universe) add(file)
  for (const change of input.changes) if (change.status !== 'A') add(change.path)
  return known
}

/** A file name written whole: not the end of a longer one (`agent-main.ts`), but also right after an escape (`\\nmain.ts`). */
const wholeName = (base: string) => new RegExp(`(?<!(?<!\\\\)[\\w.-])${escaped(base)}(?![\\w-])`, 'u')

/** What marks the readers of one changed path: in any source, and in the sources of its own folder (`beside`). */
type Marked = { readonly path: string; readonly marks: ReadonlyArray<Mark>; readonly beside?: { readonly folder: string; readonly mark: Mark } }

/**
 * A data path's own name as a reader mark, unless every folder has one (`README.md`, `package.json`, `index.ts`).
 * `main.ts` is the entry of some fifty programs: whoever starts one from another folder spells the program's folder too.
 * Without it an edit of `tooling/test-select/main.ts` had 631 of 728 left-out files behind it, for the name alone (2026-12-24).
 */
const namedMark = (path: string): Marked => {
  const base = path.slice(path.lastIndexOf('/') + 1)
  if (genericNames.has(base) || base === 'package.json' || base === 'index.ts') return { path, marks: [] }
  const mark: Mark = [wholeName(base), readsCheckout]
  const folder = folderOf(path)
  if (base !== 'main.ts' || folder === '.') return { path, marks: [mark] }
  const own = folder.slice(folder.lastIndexOf('/') + 1)
  return { path, marks: [[...mark, new RegExp(`['"\`/]${escaped(own)}['"\`/]`, 'u')]], beside: { folder, mark } }
}

/**
 * Documentation and evidence: notes, research captures, a feature's recorded output. A unit test that reads one by path
 * is traced (or spells it, and the marks find it) and the tree guards check the tree, so when neither names a reader the
 * path selects nothing — not its owning package's unit files, which a fixture or a table with no trace would (2026-12-13:
 * one edited `apps/web/artifacts/…/*.txt` put every apps/web unit file behind a docs fold).
 */
const docsPath = (path: string) => path.endsWith('.md') || /(?:^|\/)(?:docs|research|artifacts)\//u.test(path)

/** A module a test file can load: the code an added file can be, as opposed to data a test reads at run time. */
const moduleFile = (path: string) => /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(path) && !path.endsWith('.d.ts')

/**
 * `cwd` and a path the VCS or the record printed as one absolute path. Both print `/`-joined paths relative to the
 * checkout, and the checkouts this reads are the ones it runs on, so joining is the whole of the resolution.
 */
const absolute = (cwd: string, file: string) => (file.startsWith('/') ? file : `${cwd.replace(/\/+$/, '')}/${file}`)

/**
 * Whether one decoded record can answer for itself: every dependency index it holds is a whole number inside its own
 * module list. Vitest interns modules per project and writes their indices, so a negative, fractional or out-of-range
 * index is a file a crash or a partial write left behind, and reading it as "this row loaded no such module" would turn
 * one damaged number into a unit that looks recorded while the edge it lost is exactly the edge the change touched.
 */
const completeRecord = (record: ProjectRecord): boolean => {
  const modules = record.modules ?? []
  const inside = (index: number) => Number.isInteger(index) && index >= 0 && index < modules.length
  return [...(record.config?.deps ?? []), ...(record.globalSetup?.deps ?? []), ...Object.values(record.files ?? {}).flatMap(row => row.deps)].every(inside)
}

/**
 * The test files every record in the pinned cache directory knows, with the modules each one loaded, or `none`. A record
 * whose own indices do not all name its own modules is dropped whole, before it contributes a row or an input: the rows
 * it cannot complete would otherwise read as recorded units that nothing selects, and a unit without a valid row runs
 * through the unrecorded-universe path instead, which is the answer a record that cannot be trusted deserves.
 */
const recordedFiles = Effect.fn('recorded files')(function* (cwd: string, only?: ReadonlySet<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(yield* recordDirectory(cwd), 'vitest')
  const entries = yield* Effect.option(fs.readDirectory(directory))
  if (Option.isNone(entries)) return Option.none<RecordedFiles>()
  // One record file per run this cache directory has seen: read them all, then fold the ones that decode.
  const texts = yield* Effect.forEach(entries.value, entry => Effect.option(fs.readFileString(path.join(directory, entry, recordFile))))
  return yield* foldRecords({ cwd, texts: texts.flatMap(Option.toArray), only })
})

/**
 * The `unit` rows of record files' texts, folded; a text that does not decode or holds no complete record is skipped.
 * `only` names the test files whose rows are wanted: a batch of ten asks for ten of the 3700.
 */
const foldRecords = Effect.fn('test-select fold records')(function* (input: {
  readonly cwd: string
  readonly texts: ReadonlyArray<string>
  readonly only?: ReadonlySet<string> | undefined
}) {
  const cwd = input.cwd
  const records = yield* Effect.forEach(input.texts, text =>
    Effect.map(Effect.option(Schema.decodeUnknownEffect(Schema.fromJsonString(Records))(text)), decoded =>
      Option.flatMap(decoded, value => Option.fromUndefinedOr(value.projects[projectName])),
    ),
  )

  const recorded = new Map<string, Set<string>>()
  const inputs = new Set<string>()
  for (const facts of records) {
    if (Option.isNone(facts)) continue
    if (!completeRecord(facts.value)) continue
    const modules = (facts.value.modules ?? []).map(file => absolute(cwd, file))
    for (const index of [...(facts.value.config?.deps ?? []), ...(facts.value.globalSetup?.deps ?? [])]) {
      const module = modules[index]
      if (module !== undefined) inputs.add(module)
    }
    for (const [file, entryRecord] of Object.entries(facts.value.files ?? {})) {
      if (input.only?.has(file) === false) continue
      const loaded = recorded.get(file) ?? new Set<string>()
      for (const index of entryRecord.deps) {
        const module = modules[index]
        if (module !== undefined) loaded.add(module)
      }
      recorded.set(file, loaded)
    }
  }
  return recorded.size === 0 ? Option.none<RecordedFiles>() : Option.some<RecordedFiles>({ files: recorded, inputs })
})

/**
 * What a test file's pass depends on, from this checkout's own records: the modules its last recorded run loaded, plus
 * the files it read, listed and probed without importing them. A content address can name these, so a pass earned for a
 * file whose closure did not move is still true after an unrelated file landed.
 */
export interface CheckoutClosure {
  /** Per unit test file (repo-relative): the repository files its last recorded run loaded, repo-relative. */
  readonly files: ReadonlyMap<string, ReadonlyArray<string>>
  /** The project's own inputs, repo-relative: its config modules and its global setup modules. */
  readonly inputs: ReadonlyArray<string>
}

/**
 * The unit record of this checkout, or `none` when no complete record exists (a fresh checkout, a run that never
 * recorded, a record whose indices do not name its own modules). With `only` it holds the rows of those test files alone.
 */
export const recordOf = Effect.fn('test-select record')(function* (cwd: string, only?: ReadonlySet<string>) {
  const path = yield* Path.Path
  const recorded = yield* recordedFiles(cwd, only)

  if (Option.isNone(recorded)) return Option.none<CheckoutClosure>()
  // The files share most of their modules: each path is made relative once, not once per test file that imports it.
  const known = new Map<string, string>()
  const relative = (file: string) => {
    const seen = known.get(file)
    if (seen !== undefined) return seen
    const made = path.relative(cwd, file).split(path.sep).join('/')
    known.set(file, made)

    return made
  }
  const files = new Map<string, ReadonlyArray<string>>()
  for (const [file, modules] of recorded.value.files) files.set(file, [...modules].map(relative).sort())
  return Option.some<CheckoutClosure>({ files, inputs: [...recorded.value.inputs].map(relative).sort() })
})

/** One entry of `vitest list --filesOnly --json`: the module's absolute path and the project that collected it. */
const Listed = Schema.Array(Schema.Struct({ file: Schema.String, projectName: Schema.optionalKey(Schema.String) }))

/**
 * Every `unit` test file on disk, as paths relative to the checkout, asked of Vitest itself: `list --filesOnly` is the
 * one answer that cannot disagree with what a run would collect (a `.test.ts` a name-shape guess would count and the
 * project's `include`/`exclude` would not, and the reverse). It is the universe an unrecorded file comes from, so it is
 * called only when a record exists, and a failure is a failure — never an empty list, which would read as "nothing to
 * run".
 */
const unitFiles = (cwd: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const target = yield* fs.makeTempFileScoped({ suffix: '.json' })
      const args = [path.join(cwd, vitestBin), 'list', '--project', projectName, '--filesOnly', `--json=${target}`]
      const spelled = ['node', ...args].join(' ')
      const refused = (why: string) =>
        new TestSelectFailed({
          message: `\`${spelled}\` could not list the unit test files: ${why}`,
          hint: 'Run node node_modules/vitest/vitest.mjs list --project unit --filesOnly in this checkout to see why Vitest cannot list the unit files.',
        })
      const result = yield* runCommand({ command: 'node', args, cwd, timeout: '120 seconds' })
      if (result.timedOut) return yield* refused('it timed out')
      if (result.code !== 0) return yield* refused(result.stderr.trim() || `exit ${result.code}`)
      const text = yield* Effect.option(fs.readFileString(target))
      if (Option.isNone(text)) return yield* refused('it wrote no list')
      const decoded = yield* Effect.option(Schema.decodeUnknownEffect(Schema.fromJsonString(Listed))(text.value))
      if (Option.isNone(decoded)) return yield* refused('its answer was not the list `--filesOnly` prints')

      return decoded.value.map(entry => path.relative(cwd, entry.file))
    }),
  )

/** A refusal: the whole `unit` project runs, and these are the paths that decided it. */
const selectionFull = (reason: Extract<Selection, { _tag: 'Full' }>['reason'], paths: ReadonlyArray<string>): Extract<Selection, { _tag: 'Full' }> => ({
  _tag: 'Full',
  reason,
  paths: [...paths],
})

/**
 * A path whose loaded set the record can decide: one the change modified, or the target of a rename. An added or a
 * deleted path is refused before this, because no record can name what loaded it.
 */
const decides = (change: Change) => change.status === 'M' || change.status === 'R'

/**
 * Code that reads where the trace cannot see (`tooling/vitest/trace-reads.ts` wraps the worker's `node:fs`): a child
 * process, a worker thread, or a bundler or compiler that reads natively. With a trace, a module's own reads are
 * recorded, so a reader mark counts only in a source that also does one of these. Measured on the 2026-12-13 research
 * fold: without it, `plugins/plugin-manager/src/templates/provider/index.ts` (a scaffold that spells `README.md` and
 * `'plugins'`, loaded by 299 unit files) selected all 299 for any plugin README edit.
 */
const untraced =
  /ChildProcess|child_process|\b(?:spawn|spawnSync|execFile|execFileSync|execSync|fork)\(|new Worker\(|from ['"](?:vite|rolldown|esbuild|tsdown|oxc-[a-z-]+)['"]/u

/** A repository module a record names, as opposed to a dependency under `node_modules`: the code a reader's marks live in. */
const ownModule = (root: string, module: string) => module.startsWith(`${root.replace(/\/+$/, '')}/`) && !module.includes('/node_modules/')

/**
 * The unit files that read a path no module imports (`readerMarks`): those whose own source, or a repository module the
 * record says they loaded, carries one of the marks. Every source is read once, whatever the number of changed paths.
 * A file whose trace is complete answers for its own source only: a module it loaded that names the path and could start
 * a program did not, so it read nothing there. A server module naming `src/web/entry.ts` for Vite put 451 unit files
 * behind that entry, and a hint naming `features.json` put 369 behind any plugin's list (2026-12-24).
 */
const pathReaders = Effect.fn('test-select path readers')(function* (input: {
  readonly root: string
  readonly records: Recorded
  readonly marks: ReadonlyArray<Marked>
  /** The changed programs (`ProgramReaders`): the module that names one is often not the one that starts it. */
  readonly programs: ReadonlyArray<string>
  /** With a trace, the in-process reads are known: only a source that reads out of the trace's sight counts. */
  readonly traced: boolean
  readonly complete: ReadonlySet<string>
  readonly text: (file: string) => Effect.Effect<string, never, Reads>
}) {
  const readers = new Map<string, Set<string>>()
  if (input.marks.every(entry => Array.isReadonlyArrayEmpty(entry.marks)) && Array.isReadonlyArrayEmpty(input.programs)) return readers
  const sources = new Set<string>()
  const loadedModules = new Set<string>()
  const records = [...input.records].map(([file, loaded]) => [file, input.complete.has(file) ? [] : loaded] as const)
  for (const [file, loaded] of records) {
    sources.add(absolute(input.root, file))
    for (const module of loaded) loadedModules.add(module)
  }
  for (const module of loadedModules) if (ownModule(input.root, module)) sources.add(module)
  // Per source, the changed paths one of whose marks it carries.
  const marked = new Map<string, ReadonlyArray<string>>()
  const markedBy = (source: string, text: string) => {
    if (input.traced && !untraced.test(text)) return []
    const carries = (mark: Mark) => mark.every(pattern => pattern.test(text))
    const inside = (folder: string) => source.startsWith(`${absolute(input.root, folder)}/`)

    return input.marks
      .filter(entry => entry.marks.some(carries) || (entry.beside !== undefined && inside(entry.beside.folder) && carries(entry.beside.mark)))
      .map(entry => entry.path)
  }
  // Per source, the changed programs it names, and the sources that can start a process.
  const names = ProgramReaders.namesPrograms({ changed: input.programs, text: file => input.text(absolute(input.root, file)) })
  const naming = new Map<string, ReadonlySet<string>>()
  const spawning = new Set<string>()
  const relative = (source: string) => source.slice(input.root.replace(/\/+$/, '').length + 1)
  // The text with its comments is asked first, and only a source it marks is parsed to ask its code: parsing every loaded
  // module took 14.8 of the selection's 26.7 s on a 12-thread Linux host (2026-12-23).
  yield* Effect.forEach(
    [...sources],
    source =>
      Effect.gen(function* () {
        const text = yield* input.text(source)
        if (untraced.test(text)) spawning.add(source)
        const starts = Array.isReadonlyArrayNonEmpty(input.programs) && namesCheckout(text) && (yield* names({ path: relative(source), code: text })).size > 0
        if (!starts && Array.isReadonlyArrayEmpty(markedBy(source, text))) return
        const code = yield* codeOf({ path: source, text })
        const paths = markedBy(source, code)
        if (Array.isReadonlyArrayNonEmpty(paths)) marked.set(source, paths)
        if (starts && namesCheckout(code)) naming.set(source, yield* names({ path: relative(source), code }))
      }),
    { concurrency: 32, discard: true },
  )

  for (const [file, loaded] of records) {
    const own = [absolute(input.root, file), ...loaded]
    const starts = !input.traced || own.some(source => spawning.has(source))
    for (const source of own) {
      for (const path of [...(marked.get(source) ?? []), ...(starts ? (naming.get(source) ?? []) : [])])
        readers.set(file, (readers.get(file) ?? new Set<string>()).add(path))
    }
  }
  return readers
})

/** A folder glob Vite expands in the main process, where no trace sees the listing: the call, not its name in a comment. */
const globCall = /import\.meta\.glob\s*[(<]/

/**
 * The unit files that load an added module's folder. Nothing recorded can import a file the base did not hold, so its
 * loaders are the importers the change modified (the record selects those) and whatever finds modules by folder — a
 * plugin index, a migrations list, a dynamic `import()` of a sibling. Those loaded a sibling at base: every unit file
 * that loaded a module in the nearest folder the record knows runs. With a trace, a folder listed through `fs` is answered
 * by its listers, and only a glob the bundler expands in the main process is left: of those files, the ones that loaded a
 * source with an `import.meta.glob`. One new module nothing imports selected 1,344 files before that (2026-12-24).
 */
const folderLoaders = Effect.fn('test-select folder loaders')(function* <R>(input: {
  readonly root: string
  readonly records: Recorded
  readonly added: ReadonlyArray<string>
  readonly traced: boolean
  readonly text: (file: string) => Effect.Effect<string, never, R>
}) {
  const selected = new Set<string>()
  for (const file of input.added) {
    const parts = file.split('/').slice(0, -1)
    // A glob loaded a sibling at base: walking up past the module's own folder put all 35 `verification/` unit files behind
    // one new bench script (2026-12-13).
    for (let depth = parts.length; depth >= (input.traced ? parts.length : 0); depth--) {
      const prefix = `${absolute(input.root, parts.slice(0, depth).join('/')).replace(/\/+$/, '')}/`
      const loaders = [...input.records].filter(([, loaded]) => [...loaded].some(module => module.startsWith(prefix) && ownModule(input.root, module)))
      if (loaders.length === 0) continue
      for (const [loader] of loaders) selected.add(loader)
      break
    }
  }
  if (!input.traced || selected.size === 0) return [...selected]
  const sourcesOf = (file: string) => [absolute(input.root, file), ...(input.records.get(file) ?? [])]
  const globbing = new Set<string>()
  yield* Effect.forEach(
    new Set([...selected].flatMap(sourcesOf)),
    source => Effect.map(input.text(source), text => (globCall.test(text) ? globbing.add(source) : undefined)),
    { concurrency: 32, discard: true },
  )

  return [...selected].filter(file => sourcesOf(file).some(source => globbing.has(source)))
})

/**
 * Every path any record names: the test files it recorded, and the modules each one loaded, absolute. A modified path
 * outside this set is an input no record saw — the data file a test file reads at run time, the fixture it parses — and
 * a record lists imports, never reads, so no import edge can stand in for it.
 */
const namedBy = (records: RecordedFiles, cwd: string): ReadonlySet<string> => {
  const named = new Set<string>()
  for (const [file, loaded] of records.files) {
    named.add(absolute(cwd, file))
    for (const module of loaded) named.add(module)
  }
  for (const input of records.inputs) named.add(input)
  return named
}

/** Whether a path is a `unit` test file, by the names its project collects: `*.test.ts`, never a `*.system.test.ts`. */
const testFile = (file: string) => file.endsWith('.test.ts') && !file.endsWith('.system.test.ts')

/**
 * The `unit` files that read a contribution table, and so can be broken by a change the record has no edge to. A plugin
 * contributes a command, a tool or a generated index, and these files load the result: `cliTree` and `commandTable`
 * reach the contributed commands through generated indexes and dynamic imports, log nothing to an import graph, and the
 * plugin-boundaries and agents-md tests read the manifests and the rules table. On 2026-12-01 `notre fleet drain` and `notre
 * worker cache clear` landed with `apps/cli/test/contract.test.ts` unselected, the land gate passed and main went red;
 * CI's full unit run caught it. One named constant, because a path shape is the whole of the trigger: whatever matches
 * `tableChange` runs every file here.
 */
const tableReaders: ReadonlyArray<string> = [
  'apps/cli/test/command-table.test.ts',
  'apps/cli/test/contract.test.ts',
  'apps/cli/test/w1.test.ts',
  'apps/cli/test/render-parity-runs.test.ts',
  'apps/cli/test/render-parity-triggers.test.ts',
  'apps/cli/test/render-parity.test.ts',
  'tooling/plugin-boundaries/test/*.test.ts',
  'tooling/agents-md/test/*.test.ts',
]

const tableReaderPatterns = tableReaders.map(segmentPattern)

/**
 * Whether a changed path can change what a contribution table says without any import edge to show it: a plugin's CLI
 * command, a generated index, the command table, a plugin's manifest or feature list, a plugin-boundaries config.
 */
const tableChange = (path: string): boolean =>
  /^plugins\/[^/]+\/src\/cli\//.test(path) ||
  path.endsWith('.gen.ts') ||
  path === 'apps/cli/src/command-table.ts' ||
  /^plugins\/[^/]+\/(package\.json|features\.json)$/.test(path) ||
  /^tooling\/plugin-boundaries\/[^/]+\.json$/.test(path)

/**
 * The `unit` files the change must run because it reaches them through a table and never through an import, from the
 * names `vitest list` collects: a name no `unit` project collects is not a file anything would run.
 */
const tableReadersFor = (input: { readonly changed: ReadonlyArray<string>; readonly universe: ReadonlyArray<string> }) =>
  input.changed.some(tableChange) ? input.universe.filter(file => tableReaderPatterns.some(pattern => pattern.test(file))) : []

/**
 * The files a change selects: a test file it touched, a test file whose recorded dependencies include a modified or
 * renamed module — Vitest's own rule, applied to the paths `base` names rather than to the last run's timestamps — and
 * every test file on disk the record does not know.
 *
 * `universe` is what Vitest collects, so an unrecorded file is one the record never saw run. It runs (Vitest's own rule:
 * a file without a record always runs), whether or not the change touched it: an executor workspace records the few
 * files it ran, and the ones it did not are exactly the ones a change must not skip.
 *
 * `readers` are the files `tableReadersFor` names: selected by the change's shape, not by the record, and counted as
 * unrecorded when the record does not know them, exactly like every other file a record cannot answer for.
 */
const selectedBy = (input: {
  readonly records: Recorded
  readonly changed: ReadonlyArray<Change>
  readonly universe: ReadonlyArray<string>
  readonly cwd: string
  /** False for a file that loads the changed path and cannot see this edit of it (`BootTables`). */
  readonly reaches: (file: string, path: string) => boolean
  readonly readers: ReadonlyMap<string, ReadonlyArray<string>>
}) => {
  // A deleted module is in the record of every file that loaded it, and each of those must run: it breaks them or they
  // no longer load it. An added test file runs too, also when a record already names it (a record newer than the base).
  const touched = new Map(
    input.changed
      .filter(change => decides(change) || change.status === 'D' || change.status === 'A')
      .map(change => [absolute(input.cwd, change.path), change.path] as const),
  )
  const why = new Map<string, Array<string>>()
  const because = (file: string, reason: string) => {
    const reasons = why.get(file) ?? []
    if (!reasons.includes(reason)) reasons.push(reason)
    why.set(file, reasons)
  }
  for (const [file, loaded] of input.records) {
    const own = touched.get(absolute(input.cwd, file))
    if (own !== undefined) because(file, `changed ${own}`)
    for (const module of loaded) {
      const path = touched.get(module)
      if (path !== undefined && path !== own && input.reaches(file, path)) because(file, `imports ${path}`)
    }
  }
  const unrecorded: Array<string> = []
  for (const file of input.universe) {
    if (input.records.has(file) || why.has(file)) continue
    because(file, 'unrecorded')
    unrecorded.push(file)
  }
  for (const [file, reasons] of input.readers) {
    if (!why.has(file) && !input.records.has(file)) unrecorded.push(file)
    for (const reason of reasons) because(file, reason)
  }
  return { files: [...why.keys()].sort(), unrecorded: unrecorded.sort(), why }
}

/** The operations each unit file is recorded to reach, from the `test/boot.gen.json` of its package. */
const bootRows = Effect.fn('test-select boot rows')(function* <R>(input: {
  readonly universe: ReadonlyArray<string>
  readonly after: (file: string) => Effect.Effect<Option.Option<string>, never, R>
}) {
  return new Map(
    (yield* Effect.forEach(
      new Set(input.universe.flatMap(file => BootTables.packageOf(file) ?? [])),
      directory =>
        Effect.map(input.after(`${directory}/test/boot.gen.json`), text =>
          Object.entries(Option.getOrElse(Option.flatMap(text, BootTables.rowsOf), () => ({}))).map(([file, row]): readonly [string, typeof row] => [
            `${directory}/${file}`,
            row,
          ]),
        ),
      { concurrency: 16 },
    )).flat(),
  )
})

/**
 * Whether an edited boot table can reach a test file that loads it. A file that spells the table's name reads it itself
 * and always counts.
 */
const bootTablesReach = Effect.fn('test-select boot tables')(function* <R>(input: {
  readonly changes: ReadonlyArray<Change>
  readonly universe: ReadonlyArray<string>
  readonly root: string
  readonly text: (file: string) => Effect.Effect<string, never, R>
  readonly before: (file: string) => Effect.Effect<Option.Option<string>, never, R>
  readonly after: (file: string) => Effect.Effect<Option.Option<string>, never, R>
}) {
  const edits = input.changes.filter(change => change.status === 'M' && BootTables.isTable(change.path)).map(change => change.path)
  if (edits.length === 0) return () => true
  const rows = yield* bootRows(input)
  const also: Readonly<Record<string, { readonly plugins: ReadonlyArray<string> }>> = Option.getOrElse(
    Option.flatMap(yield* input.after(BootTables.alsoPath), BootTables.alsoOf),
    () => ({}),
  )
  const whole = new Set<string>(Object.keys(Option.getOrElse(Option.flatMap(yield* input.after(BootTables.wholePath), BootTables.wholeOf), () => ({}))))
  const rowed = {
    operations: (file: string) => rows.get(file),
    whole: (file: string) => whole.has(file) || whole.has(BootTables.packageOf(file) ?? ''),
    also: (file: string) => also[file]?.plugins ?? [],
  }
  const reach = new Map(
    (yield* Effect.forEach(edits, path =>
      Effect.map(Effect.all({ before: input.before(path), after: input.after(path) }), sides =>
        Option.toArray(Option.map(BootTables.reaches(path, sides, rowed), reached => [path, reached] as const)),
      ),
    )).flat(),
  )
  const spelling = new Set(
    yield* Effect.filter(input.universe, file => Effect.map(input.text(absolute(input.root, file)), text => /test-boot|boot\.gen/u.test(text)), {
      concurrency: 32,
    }),
  )

  return (file: string, path: string) => reach.get(path)?.(file) !== false || spelling.has(file)
})

/**
 * The answer for one change, from what `select` read: the record, the change, and three readers — a file's text by
 * absolute path, and a checkout path's text after and before the change (`none` when that side has no such file).
 *
 * The rules apply in the order a reader needs them: a toolchain path names the file's role (a manifest edit only when it
 * moves more than `inertFields`), a non-test addition that is not a module or a reader-marked path is in no record, a
 * deletion makes every record that read the file stale unless only marked readers read it, a checkout with no record can
 * answer nothing, and a modified path the record does not name is an input it never saw — and only then is a selection
 * answered, from the files the record knows plus the ones it does not, the readers the change's shape names (contribution
 * tables, tree guards, marked readers, an added module's folder loaders).
 */
const ruled = Effect.fn('test-select rules')(function* (input: {
  readonly root: string
  readonly changes: ReadonlyArray<Change>
  readonly records: Option.Option<RecordedFiles>
  readonly traces: Option.Option<Traces>
  readonly universe: Effect.Effect<ReadonlyArray<string>, TestSelectFailed | PlatformError.PlatformError, Reads>
  readonly text: (file: string) => Effect.Effect<string, never, Reads>
  readonly after: (file: string) => Effect.Effect<Option.Option<string>, never, Reads>
  readonly before: (file: string) => Effect.Effect<Option.Option<string>, never, Reads>
  /** What each unit file executed when recorded: a file only imports selected is dropped when its pass still holds. */
  readonly coverage?: Option.Option<ReadonlyMap<string, FileCoverage>> | undefined
  /** Answers a toolchain path like any other path: what the record knows about the change beside what no record can. */
  readonly pastToolchain?: boolean | undefined
}) {
  const { root, records } = input
  // A source edit that only moved comments or whitespace changes nothing a test observes: it selects no importer and
  // trips no full-project rule; a test file's environment docblock is a comment a tool reads, so it never counts. A file
  // a test reads as text still reaches that reader through the trace below.
  const inertChanges = yield* Effect.filter(
    input.changes.filter(change => change.status === 'M' && commentOnlyCandidate(change.path) && !change.path.endsWith('.system.test.ts')),
    change =>
      Effect.flatMap(Effect.all([input.before(change.path), input.after(change.path)]), ([before, after]) =>
        Option.isSome(before) && Option.isSome(after) ? commentOnly({ path: change.path, before: before.value, after: after.value }) : Effect.succeed(false),
      ),
    { concurrency: 8 },
  )
  const commentInert = inertChanges.map(change => ({ path: change.path, why: 'comment-only' as const }))
  // A system test file is no unit file and no unit file loads it: the system gate runs the ones a change touched.
  const changes = input.changes.filter(change => !change.path.endsWith('.system.test.ts') && !inertChanges.includes(change))
  // A path the record lists as the unit project's config or global setup decides which files run, which no path shape
  // (`toolchain`) can tell: those modules live wherever the project puts them.
  const inputs: ReadonlySet<string> = Option.isSome(records) ? records.value.inputs : new Set<string>()
  // A lockfile edit is read, not refused: the packages it moved reach some importers, and only the toolchain reaches all.
  const lockfileEdit = changes.some(change => change.path === 'pnpm-lock.yaml' && change.status === 'M')
  const lockSides = lockfileEdit ? yield* Effect.all([input.before('pnpm-lock.yaml'), input.after('pnpm-lock.yaml')]) : undefined
  const impact =
    lockSides !== undefined && Option.isSome(lockSides[0]) && Option.isSome(lockSides[1])
      ? LockfileImpact.of({ before: lockSides[0].value, after: lockSides[1].value })
      : undefined
  // The workspace's importers: who owns a path, and which manifests belong to a workspace package.
  const lockAfter = lockSides?.[1] ?? (yield* input.after('pnpm-lock.yaml'))
  const lockImporters = LockfileImpact.importers(Option.getOrElse(lockAfter, () => ''))
  if (impact?._tag === 'Toolchain' && input.pastToolchain !== true) return selectionFull('toolchain', [`pnpm-lock.yaml (${impact.why})`])
  // A manifest's dependency fields are inert either way: without the lockfile, `--frozen-lockfile` refuses the edit;
  // with it, the lockfile's importers carry it.
  const edited = changes.filter(change => change.status === 'M' && manifest(change.path)).map(change => change.path)
  const inertFieldsOf = new Map<string, ReadonlyArray<string>>()
  const formerTargets = new Set<string>()
  yield* Effect.forEach(
    edited,
    file =>
      Effect.map(Effect.all([input.before(file), input.after(file)]), ([before, after]) =>
        Option.match(inertManifest(before, after), {
          onSome: fields => {
            inertFieldsOf.set(file, fields)
          },
          onNone: () => {
            const targets = retargeted(before, after)
            if (Option.isNone(targets)) return
            inertFieldsOf.set(file, ['exports'])
            for (const target of targets.value) formerTargets.add(absolute(root, folderOf(file) === '.' ? target : `${folderOf(file)}/${target}`))
          },
        }),
      ),
    { discard: true },
  )
  // A modified manifest that moves more than inert fields: the root one is the toolchain only when it moves a toolchain
  // dependency or pnpm itself; a workspace package's selects that package's consumers; any other is data.
  const movedManifests = changes.filter(change => change.status === 'M' && manifest(change.path) && !inertFieldsOf.has(change.path)).map(change => change.path)
  const rootMoved = movedManifests.includes('package.json')
  const rootToolchain =
    rootMoved && toolchainManifest(...(yield* Effect.all([input.before('package.json'), input.after('package.json')]))) ? ['package.json'] : []
  const packageDirs = new Set(
    movedManifests.map(folderOf).filter(directory => (directory === '.' ? rootToolchain.length === 0 : lockImporters.includes(directory))),
  )
  const workspaceYaml = changes.some(change => change.path === 'pnpm-workspace.yaml' && change.status === 'M')
    ? catalogOnly(...(yield* Effect.all([input.before('pnpm-workspace.yaml'), input.after('pnpm-workspace.yaml')])))
    : false
  const marked = (path: string) =>
    manifest(path)
      ? inertFieldsOf.has(path) || packageDirs.has(folderOf(path))
      : readerMarks(path).length > 0 ||
        captureInput(path) ||
        (path === 'pnpm-lock.yaml' && impact?._tag === 'Importers') ||
        (path === 'pnpm-workspace.yaml' && workspaceYaml)
  // `tooling/quarantine/quarantine.json` decides which test files the `unit` project collects (vitest.config.ts reads it),
  // so the record names it as an input and every gate that touched it ran the whole project (12 of the 102 full gates
  // all-time, 5 of the 10 in 2026-12-11..12). It reaches nothing else: the files an edit released join the unit project and
  // must run, the ones it quarantined leave it for the quarantine job, and tooling/quarantine's own tests check the entry
  // (owner target 2026-12-13: a tooling edit selects its own dependents, never everything). A list nobody can parse stays
  // the toolchain: its own tests check it, and the answer names no reader.
  const quarantineEdit = changes.some(change => change.path === quarantinePath && change.status === 'M')
  const quarantineSides = quarantineEdit ? yield* Effect.all([input.before(quarantinePath), input.after(quarantinePath)]) : undefined
  const quarantineMove =
    quarantineSides === undefined
      ? Option.none<{ readonly released: ReadonlyArray<string>; readonly quarantined: ReadonlyArray<string> }>()
      : quarantineReleased({ before: quarantineSides[0], after: quarantineSides[1] })
  const quarantineNarrow = Option.isSome(quarantineMove)
  const released = Option.match(quarantineMove, { onNone: (): ReadonlyArray<string> => [], onSome: move => move.released })
  // A tsconfig edit that moved only which files it covers reaches the files it now covers or no longer does.
  const scoped = new Map<string, (file: string) => boolean>()
  yield* Effect.forEach(
    changes.filter(change => change.status === 'M' && TsconfigScope.isTsconfig(change.path)),
    ({ path }) =>
      Effect.map(Effect.all([input.before(path), input.after(path)]), ([before, after]) =>
        Option.map(TsconfigScope.covers({ path, before, after }), covers => scoped.set(path, covers)),
      ),
    { discard: true },
  )
  // Their readers are known only from a read trace, and a deleted or renamed one stops every run: both keep the wide rule.
  const traced = traceable(input.traces, records)
  const runnerEdits = Option.isSome(traced) ? changes.filter(change => change.status === 'M' && runnerInputs.has(change.path)).map(change => change.path) : []
  const toolchainPaths = changes
    .map(change => change.path)
    .filter(path => !runnerEdits.includes(path))
    .filter(path => path !== quarantinePath || !quarantineNarrow)
    .filter(path => !(path === 'pnpm-lock.yaml' && impact?._tag === 'Importers'))
    .filter(path => !(path === 'pnpm-workspace.yaml' && workspaceYaml))
    .filter(path => !scoped.has(path) || inputs.has(absolute(root, path)))
    .filter(path => toolchain(path) || rootToolchain.includes(path) || inputs.has(absolute(root, path)) || addedRootManifest(path, changes))
  if (toolchainPaths.length > 0 && input.pastToolchain !== true) return selectionFull('toolchain', toolchainPaths)
  // A new test file is selected by the unrecorded rule below: it is on disk, so `vitest list` names it. A new module is
  // answered by its importers (modified files the record selects) and whoever listed its folder; a new data file by
  // whoever probed it or listed its folder. Without a trace, nothing can name those readers.
  const added = changes
    .filter(change => change.status === 'A' && !testFile(change.path) && !moduleFile(change.path) && !marked(change.path))
    .map(change => change.path)
  if (added.length > 0 && Option.isNone(traced)) return selectionFull('added', added)
  const deleted = changes.filter(change => change.status === 'D' && !marked(change.path)).map(change => change.path)
  if (deleted.length > 0 && Option.isNone(traced)) return selectionFull('deleted', deleted)
  if (Option.isNone(records)) return selectionFull('no-record', [])
  // Only the inputs the record names can be answered for, and it names imports. A modified file it names from nowhere
  // is an input it never saw — a data file a test file reads, a fixture it parses — and a test file that imports it
  // says nothing about the other readers: an import does not record every read. The trace names them.
  const named = namedBy(records.value, root)
  const unknown = changes
    .filter(change => decides(change) || (change.status === 'M' && manifest(change.path) && !marked(change.path)))
    .filter(change => change.path !== quarantinePath || !quarantineNarrow)
    .filter(change => !testFile(change.path) && !marked(change.path) && !named.has(absolute(root, change.path)))
    .map(change => change.path)
  if (unknown.length > 0 && Option.isNone(traced)) return selectionFull('unrecorded-input', unknown)
  const universe = yield* input.universe
  // What the trace answers: every changed path's readers, listers and probers. A data path it names no reader for is
  // answered by its owning workspace package's unit files, and said so in `fallbacks`.
  const dataPaths = [...new Set([...added, ...deleted.filter(path => !moduleFile(path)), ...unknown])]
  const knownFolders = Option.isSome(traced) ? folders({ records: records.value, universe, root, changes }) : new Set<string>()
  // Per selected reader, why: the rule and the changed path that reached it (`--why`).
  const reasons = new Map<string, Array<string>>()
  const because = (files: Iterable<string>, reason: string) => {
    for (const file of files) reasons.set(file, [...(reasons.get(file) ?? []), reason])
  }
  const reaches = yield* bootTablesReach({ changes, universe, root, text: input.text, before: input.before, after: input.after })
  const tracedFiles = new Set<string>()
  const fallbacks: Array<string> = []
  const docsInert: Array<string> = []
  if (Option.isSome(traced)) {
    if (changes.length > 0) because(traced.value.unplaced, 'unplaced-link')
    const through = throughChanged({ traces: traced.value, changes })
    for (const change of [...changes, ...inertChanges]) {
      const readers = tracedReaders({ traces: traced.value, change, existed: folder => knownFolders.has(folder) })
      for (const file of through.get(change.path) ?? []) readers.add(file)
      for (const file of readers) if (!reaches(file, change.path)) readers.delete(file)
      for (const file of readers) tracedFiles.add(file)
      because(readers, `traced ${change.path}`)
      // A child or a copy opens a file past the trace, and only its probe is recorded. The tree guards read every file, so
      // they say nothing about who else does.
      if (change.status === 'M' && dataPaths.includes(change.path) && treeGuardsIn([...readers]).length === readers.size) {
        const probers = traced.value.probed.get(change.path) ?? []
        for (const file of probers) tracedFiles.add(file)
        because(probers, `probed ${change.path}`)
      }
      // A tsconfig's scope edit has no fallback: the trace names its readers and the record who loads what it covers.
      if (readers.size === 0 && dataPaths.includes(change.path) && !scoped.has(change.path)) (docsPath(change.path) ? docsInert : fallbacks).push(change.path)
    }
  }
  // A data path no trace names (the trace predates it, or its reader never ran on main) is read by a file that spells
  // its name, or by one that reads its folder: whoever read a sibling or listed the folder on main's traced run — never
  // by its whole workspace package (2026-12-13: one allowlist JSON put the 24 unit files of plugins/project-checks
  // behind a docs fold).
  const naming = yield* pathReaders({
    root,
    records: records.value.files,
    marks: fallbacks.map(namedMark),
    programs: [],
    traced: false,
    // The trace may predate the path, so it cannot vouch that nobody reads it.
    complete: new Set(),
    text: input.text,
  })
  for (const [file, paths] of naming) because([file], `fallback ${[...paths].join(', ')}`)
  if (Option.isSome(traced)) {
    const index = traced.value
    for (const path of fallbacks) {
      const folder = folderOf(path)
      const siblings = [...index.read, ...index.probed].filter(([read]) => folderOf(read) === folder).flatMap(([, files]) => [...files])
      because(new Set([...siblings, ...(index.listed.get(folder) ?? [])]), `fallback ${path}`)
    }
  }
  const tables = tableReadersFor({ changed: changes.map(change => change.path), universe })
  // The tree guards read the tree instead of importing it, so no record names them for any change: they always run.
  const guards = treeGuardsIn(universe)
  // The quarantine edit's own dependents: the files it released back into the unit project, and the tooling that validates
  // an entry. Nothing else on disk reads that list.
  const quarantineReaders = quarantineEdit ? [...released, ...universe.filter(file => file.startsWith('tooling/quarantine/test/'))] : []
  // The tests beside a runner input check what it does to a run (the run's own temporary root), which no read names.
  const runnerTests = universe.filter(file => runnerEdits.some(path => file.startsWith(runnerInputs.get(path) ?? path)))
  // A data path also carries its name as a mark: a test that spells it and finds the tree may read it in a child process,
  // which no trace sees.
  const marks = [
    ...changes.filter(change => marked(change.path)).map(change => ({ path: change.path, marks: readerMarks(change.path, inertFieldsOf.get(change.path)) })),
    ...dataPaths.map(namedMark),
  ].filter(entry => entry.marks.length > 0)
  const programs = dataPaths.filter(ProgramReaders.isProgram)
  const readers = yield* pathReaders({
    root,
    records: records.value.files,
    marks,
    programs,
    traced: Option.isSome(traced),
    complete: Option.isSome(traced) ? traced.value.complete : new Set(),
    text: input.text,
  })
  for (const [file, paths] of readers) because([file], `marks ${[...paths].join(', ')}`)

  const newModules = changes.filter(change => change.status === 'A' && moduleFile(change.path) && !testFile(change.path)).map(change => change.path)
  // Also with a trace: a folder `import.meta.glob` finds is listed by Vite in the main process, which no worker trace sees.
  const loaders = yield* folderLoaders({ root, records: records.value.files, added: newModules, traced: Option.isSome(traced), text: input.text })
  const captures = changes.some(change => captureInput(change.path)) ? universe.filter(file => captureReaderPatterns.some(pattern => pattern.test(file))) : []
  // The web build checks read the modules Vite resolves from the page sources, not the modules they import: a change to
  // a view, a sandbox page or a plugin's scene declaration reaches them, a docs, CLI or plugin landing does not.
  const buildReaders = changes.some(change => webBuildInputs.some(pattern => pattern.test(change.path))) ? universe.filter(file => webBuildTests.has(file)) : []
  // The importers the lockfile edit reaches: their own unit files, and every unit file that loaded one of their modules.
  const reachedImporters = new Set([...(impact?._tag === 'Importers' ? impact.importers : []), ...packageDirs])
  // The files share most of their modules: each path's owner is looked up once, not once per test file that loaded it
  // (2026-12-23: 1,380,849 lookups over 281 importers for 9,724 modules).
  const owners = new Map<string, string>()
  const ownerOf = (file: string) => {
    const seen = owners.get(file)
    if (seen !== undefined) return seen
    const made = LockfileImpact.owner(lockImporters, file)
    owners.set(file, made)

    return made
  }
  const owned = (file: string) => reachedImporters.has(ownerOf(file))
  const relative = (module: string) => (module.startsWith(`${root}/`) ? module.slice(root.length + 1) : module)
  // An importer that only gained dependencies resolves everything it had as before: what can differ is a module that
  // already spelled a gained name. An edited module answers through its own importers.
  const gained = new Map(impact?._tag === 'Importers' ? [...impact.gained].filter(([importer]) => !reachedImporters.has(importer)) : [])
  const editedPaths = new Set(changes.map(change => change.path))
  const beside =
    gained.size === 0
      ? []
      : [...new Set([...universe, ...[...records.value.files.values()].flatMap(modules => [...modules].map(relative))])].filter(
          file => gained.has(ownerOf(file)) && moduleFile(file) && !editedPaths.has(file),
        )
  const spellsGained = new Set(
    yield* Effect.filter(
      beside,
      file => Effect.map(input.text(absolute(root, file)), text => (gained.get(ownerOf(file)) ?? []).some(name => text.includes(name))),
      { concurrency: 32 },
    ),
  )
  const reachesPackage = (file: string) => owned(file) || spellsGained.has(file) || formerTargets.has(absolute(root, file))
  const consumers =
    reachedImporters.size === 0 && spellsGained.size === 0 && formerTargets.size === 0
      ? []
      : universe.filter(file => reachesPackage(file) || [...(records.value.files.get(file) ?? [])].some(module => reachesPackage(relative(module))))
  for (const [path, covers] of scoped)
    because(
      universe.filter(file => covers(file) || [...(records.value.files.get(file) ?? [])].some(module => covers(relative(module)))),
      `tsconfig-scope ${path}`,
    )
  const joined = yield* JoinedOperations.of({
    edits: yield* Effect.forEach(
      changes.filter(change => moduleFile(change.path) && !testFile(change.path)),
      ({ path }) => Effect.map(Effect.all({ before: input.before(path), after: input.after(path) }), sides => ({ path, ...sides })),
      { concurrency: 8 },
    ),
    text: input.after,
  })
  if (joined.size > 0) {
    const rows = yield* bootRows({ universe, after: input.after })
    for (const operation of joined)
      because(
        universe.filter(file => rows.get(file)?.includes(operation)),
        `${JoinedOperations.reason}${operation}`,
      )
  }
  because(tables, 'table-reader')
  because(guards, 'tree-guard')
  because(loaders, `folder-loader ${newModules.join(', ')}`)
  because(captures, 'capture-reader')
  because(buildReaders, 'web-build')
  because(consumers, 'package-consumer')
  because(quarantineReaders, 'quarantine')
  because(runnerTests, `runner-input ${runnerEdits.join(', ')}`)
  const reached = selectedBy({
    records: withReads({ records: records.value.files, traces: traced }),
    changed: changes,
    universe,
    cwd: root,
    readers: reasons,
    reaches,
  })
  // A selected file that spells a string the change moved is run before its neighbours, and never dropped by its imports.
  const edits = yield* Effect.forEach(
    changes.filter(change => decides(change) && !testFile(change.path)),
    change => Effect.map(Effect.all([input.before(change.path), input.after(change.path)]), Option.all),
    { concurrency: 8 },
  )
  const spelled = yield* MovedLiterals.spelledBy({
    literals: MovedLiterals.of(edits.flatMap(Option.toArray).map(([before, after]) => ({ before, after }))),
    files: reached.files,
    text: file => input.text(absolute(root, file)),
  })
  const selectedAll = {
    ...reached,
    why: new Map([...reached.why].map(([file, why]) => [file, spelled.has(file) ? [...why, `spells '${spelled.get(file)}'`] : why])),
  }
  // Land's carry at the granularity of functions: a file only an import selected, whose recorded run executed none of
  // the code that moved, keeps its pass.
  // Only beside a read trace: the import record cannot see a file a test opens (a generated file it compares), and the
  // trace is what selects that test for another reason than its imports, which keeps it out of the carry.
  const carried =
    input.coverage !== undefined && Option.isSome(input.coverage) && Option.isSome(traced)
      ? yield* carriedOf({ why: selectedAll.why, coverage: input.coverage.value, after: input.after })
      : []

  // Records are folded over many runs, so they still name test files that were deleted or renamed since.
  const kept = new Set(universe).difference(new Set(carried))
  const files = selectedAll.files.filter(file => kept.has(file))
  const unrecorded = selectedAll.unrecorded.filter(file => kept.has(file))
  const why = new Map([...selectedAll.why].filter(([file]) => kept.has(file)))
  const selected = {
    _tag: 'Selected' as const,
    files,
    recorded: files.length - unrecorded.length,
    unrecorded,
    why: Object.fromEntries(why),
    ...(carried.length > 0 ? { carried: carried.toSorted() } : {}),
  }
  // The receipt: what the answer carries that no recorded import edge can, so a reader can tell a file the shape of
  // the change selected from a file the record named.
  const receipt = [
    ...(tables.length > 0 ? (['table-readers'] as const) : []),
    ...(guards.length > 0 ? (['tree-guards'] as const) : []),
    ...(marks.length > 0 ? (['path-readers'] as const) : []),
    ...(newModules.length > 0 ? (['folder-loaders'] as const) : []),
    ...(captures.length > 0 ? (['capture-readers'] as const) : []),
    ...(buildReaders.length > 0 ? (['web-build-readers'] as const) : []),
    ...(impact?._tag === 'Importers' ? (['lockfile-consumers'] as const) : []),
    ...(packageDirs.size > 0 ? (['package-consumers'] as const) : []),
    ...(scoped.size > 0 ? (['tsconfig-scope'] as const) : []),
    ...(tracedFiles.size > 0 ? (['traced-readers'] as const) : []),
    ...(fallbacks.length > 0 ? (['package-fallback'] as const) : []),
  ]
  const answered = receipt.length === 0 ? selected : { ...selected, added: receipt }
  const withFallbacks = fallbacks.length === 0 ? answered : { ...answered, fallbacks }
  const inert = [...commentInert, ...docsInert.map(path => ({ path, why: 'docs-only' as const }))]
  return Array.isReadonlyArrayNonEmpty(inert) ? { ...withFallbacks, inert } : withFallbacks
})

/**
 * `ruled`, with what it knows kept in a toolchain answer: a batch that edits one module `vitest.config.ts` imports is not a
 * reason to forget which tests its other files reach (2026-12-24, landing 3287: 2 of 189 paths were such modules, every
 * test got the same reason, and six files that failed on main were cut from the run as if nothing connected them to it).
 */
const answer = Effect.fn('test-select answer')(function* (input: Parameters<typeof ruled>[0]) {
  const sides = new Map<string, Option.Option<string>>()
  const kept = (side: string, read: typeof input.before) => (file: string) =>
    Effect.suspend(() => {
      const seen = sides.get(`${side} ${file}`)
      return seen === undefined ? Effect.tap(read(file), text => Effect.sync(() => sides.set(`${side} ${file}`, text))) : Effect.succeed(seen)
    })
  const asked = { ...input, before: kept('before', input.before), after: kept('after', input.after) }
  const first = yield* ruled(asked)
  if (first._tag === 'Selected' || first.reason !== 'toolchain') return first
  const rest = yield* ruled({ ...asked, pastToolchain: true })

  return rest._tag === 'Full' || rest.why === undefined ? first : { ...first, why: rest.why }
})

/**
 * The checkout `directory` is inside: `jj root` when the folder is in a jj workspace, `git rev-parse --show-toplevel`
 * when it is in a git checkout. Both print the root, so one answer serves every later step — the VCS commands, the
 * cache directory and `vitest list` all read from it, and the caller may pass any folder of the checkout.
 */
const checkoutOf = Effect.fn('checkout of')(function* (directory: string) {
  const commands: ReadonlyArray<ReadonlyArray<string>> = [
    ['jj', '--no-pager', '--color=never', 'root'],
    ['git', 'rev-parse', '--show-toplevel'],
  ]
  // A tool that is not installed is not an answer: the next one may still name the checkout.
  const answers = yield* Effect.forEach(commands, ([command = '', ...args]) =>
    Effect.map(Effect.option(runCommand({ command, args, cwd: directory, timeout: '30 seconds' })), result =>
      Option.filter(result, result => result.code === 0 && !result.timedOut),
    ),
  )
  const root = answers
    .flatMap(Option.toArray)
    .map(answer => answer.stdout.trim())
    .find(name => name !== '')
  if (root === undefined)
    return yield* new TestSelectFailed({
      message: `${directory} is not inside a jj or git checkout`,
      hint: 'Run it inside the repository, or pass --directory <a folder of the checkout>.',
    })

  return root
})

/** A file's text at `base`, or `none` when the base has no such file. */
const textAt = (at: { readonly root: string; readonly base: string; readonly jj: boolean }) => (file: string) =>
  Effect.map(
    Effect.option(
      runCommand({
        command: at.jj ? 'jj' : 'git',
        args: at.jj ? ['--no-pager', '--color=never', '--ignore-working-copy', 'file', 'show', '-r', at.base, file] : ['show', `${at.base}:${file}`],
        cwd: at.root,
        timeout: '30 seconds',
      }),
    ),
    result => Option.flatMap(result, done => (done.code === 0 && !done.timedOut ? Option.some(done.stdout) : Option.none())),
  )

/**
 * The files a change has to run, or the reason the whole `unit` project runs instead.
 *
 * `directory` is any folder inside the checkout: the root is resolved from it first (`jj root`, then `git rev-parse
 * --show-toplevel`), and every later step reads from that root. `base` names the revision the change is read against; it
 * defaults to `@-` in a jj checkout and `HEAD` in git, the change each one would look for.
 *
 * The records are read before any rule answers, because they name the two inputs no path shape can: a module the unit
 * project's config or global setup imports decides which files run and what they load, so an edit there is a toolchain
 * edit. Then the rules apply in the order a reader needs them: a toolchain path names the file's role, a non-test
 * addition or a rename is in no record, a deletion makes every record that read the file stale, a checkout with no record
 * can answer nothing, and a modified path the record does not name is an input it never saw — and only then is a
 * selection answered, from the files the record knows plus the ones it does not.
 */
export const select = (input: {
  readonly base?: string | undefined
  readonly directory: string
}): Effect.Effect<TestSelection, TestSelectFailed, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* checkoutOf(input.directory)
    const jj = yield* fs.exists(path.join(root, '.jj'))
    const base = input.base ?? (jj ? '@-' : 'HEAD')
    const changes = yield* changed({ cwd: root, base })
    const records = yield* recordedFiles(root)
    const traces = yield* tracedReads(root)
    const coverage = yield* coverageOf(root)
    const selection = yield* answer({
      root,
      changes,
      records,
      traces,
      coverage,
      universe: unitFiles(root),
      text: file => fs.readFileString(file).pipe(Effect.orElseSucceed(() => '')),
      after: file => Effect.option(fs.readFileString(path.join(root, file))),
      before: textAt({ root, base, jj }),
    })

    return { root, base, changed: changes.map(change => change.path), selection }
  }).pipe(
    // The filesystem is the one boundary the steps above read: a cache directory the process may not read is the record
    // being unavailable, which a caller answers with the whole project.
    Effect.catchTag('PlatformError', error =>
      Effect.fail(
        new TestSelectFailed({
          message: `test-select could not read this checkout: ${error.message}`,
          hint: 'Check that `node_modules/.vitest` is readable and that the VCS is installed, then run `node --run test:select` again.',
        }),
      ),
    ),
    Effect.withSpan('test-select select'),
  )

/** What a `tooling/quarantine/quarantine.json` edit moves, and the path the selector reads it at. */
export class QuarantineSelect {
  static readonly path = quarantinePath
  static readonly released = quarantineReleased
}

/** Why the whole project runs, in the user's words, and what to do about it. */
const fullReason = (selection: Extract<Selection, { _tag: 'Full' }>) => {
  switch (selection.reason) {
    case 'toolchain':
      return `${selection.paths.join(', ')} decides which files run, so nothing can be carried.`
    case 'added':
      return `${selection.paths.join(', ')} is new: no record can name a test file that loaded it.`
    case 'deleted':
      return `${selection.paths.join(', ')} is gone, and every record that read it is stale.`
    case 'unrecorded-input':
      return `${selection.paths.join(', ')} is not a module any record names, and a test file may read it without importing it.`
    case 'no-record':
      return 'this checkout has no record yet (node_modules/.vitest), so nothing can answer for it.'
  }
}

/** The selector's pure core and its readers, for a caller that brings its own change and record (verification/bench/test-select). */
export class TestSelectCore {
  static readonly textAt = textAt
  /** Every `unit` file Vitest collects in a checkout: what a bounded answer to a refusal is cut from. */
  static readonly unitFiles = unitFiles
  /** The tree guards among a list of unit files: what the preflight adds to a selection that carries none. */
  static readonly treeGuardsIn = treeGuardsIn
  static readonly fullReason = fullReason
  static readonly answer = answer
  static readonly foldRecords = foldRecords
  static readonly foldTraces = foldTraces
  static readonly coverageOf = coverageOf
  static readonly coverageIn = coverageIn
  /** What moved in a checkout since `base`. */
  static readonly changed = changed
  static readonly trackedLinks = trackedLinks
  static readonly tracedReads = tracedReads
  static readonly parseJj = parseJj
}

const inertWords = {
  'comment-only': 'only comments or whitespace moved, so no test is selected for it',
  'docs-only': 'a note or evidence file no traced test reads, so its package does not run for it',
}

/** How many selected files each rule reached, largest first: `imports 120, tree-guard 55, traced 30`. */
const ruleCounts = (files: ReadonlyArray<string>, why: Readonly<Record<string, ReadonlyArray<string>>>) => {
  const counts = new Map<string, number>()
  for (const file of files)
    for (const rule of new Set((why[file] ?? []).map(reason => reason.split(' ')[0] ?? reason))) counts.set(rule, (counts.get(rule) ?? 0) + 1)
  return [...counts]
    .sort((left, right) => right[1] - left[1])
    .map(([rule, count]) => `${rule} ${String(count)}`)
    .join(', ')
}

/**
 * `test:select --why`: one line per reason the answer carries — what it added beyond the record, how many files each rule
 * reached, each inert path, each deferred file and why it was selected, or what forced a full run.
 */
export const whyLines = (selection: Selection): ReadonlyArray<string> => {
  if (selection._tag === 'Full') return selection.paths.map(path => `${path}: ${selection.reason}`)
  const why = selection.why ?? {}
  return [
    ...(selection.added ?? []).map(reason => `added: ${reason}`),
    ...(Array.isReadonlyArrayNonEmpty(selection.files) && selection.why !== undefined ? [`selected by: ${ruleCounts(selection.files, why)}`] : []),
    ...(selection.inert ?? []).map(each => `${each.path}: ${each.why} — ${inertWords[each.why]}`),
    ...(selection.unrelated?.files ?? []).map(
      file => `not related ${file}: it loads what moved and reads none of it (selected by ${(why[file] ?? ['?']).join('; ')})`,
    ),
    ...(selection.carried ?? []).map(file => `carried ${file}: its recorded run executed none of the code that moved`),
    ...(selection.deferred?.files ?? []).map(
      file =>
        `deferred ${file}: ${selection.deferred?.slow.includes(file) ? 'over the per-file cap' : selection.deferred?.refill?.includes(file) ? 'nothing connects it to the change closer than its boot' : 'over the bound'} (selected by ${(why[file] ?? ['?']).join('; ')})`,
    ),
  ]
}
