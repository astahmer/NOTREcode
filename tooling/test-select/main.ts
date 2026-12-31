import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host, layerNode } from '@notrecode/host'
import { Array, Config, Console, Effect, FileSystem, Layer, Option, Path, Record, Runtime, Schema, Stdio } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { budgeted, TestShards } from '../../plugins/project-checks/src/test-budget.ts'
import { advise, formatAdvise } from '../../plugins/project-checks/src/test-advise.ts'
import { Related } from '../../plugins/project-checks/src/related.ts'
import { recordOf, type Selection, select, TestSelectCore, TestSelectFailed, traceOf, whyLines } from '../../plugins/project-checks/src/test-select.ts'
import { ChangedFiles } from '../test-remote/changed.ts'
import { Orchestrator } from '../test-remote/orchestrator.ts'

/**
 * `node --run test:select [--base <rev>] [--json] [--run]`: the `unit` test files a change has to run, answered from
 * Vitest's record of what each file loaded. `--run` hands them to `vitest run`; a change no record can carry (a
 * toolchain file, a file added, deleted or renamed, a modified input no record names, no record) runs the whole `unit`
 * project instead, unless this machine sends checks to the fleet: then `--run` refuses it and names the fleet command;
 * without a fleet it runs only the touched and nearest unit files and leaves the rest to CI or the landing gate; only
 * `--allow-local` (or a CI opt-in) runs the whole project here. A change that selects no file starts nothing at all. `--advise` answers the other question: which
 * input files cost the most when they change, by the recorded seconds of the unit files that read them.
 */

const usage = [
  'node tooling/test-select/main.ts [--base <rev>] [--json] [--why] [--run] [--allow-local] [--budget <seconds>] [--sample-unrecorded] [--wall <seconds> --hosts <shard-hosts.tsv>] [--max-file <seconds>] [--file-overhead <seconds>] [--related] [--red-before <file>] [--no-refill] [--durations <results.json>]',
  'node tooling/test-select/main.ts --advise [--json] [--durations <results.json>]',
  '',
  "`node --run test:select`: the unit test files this checkout's change has to run, from the record of what every test",
  'file loaded (`vitest.config.ts`, `experimental.recordDependencies`). `node --run test:record` writes that record by',
  'running the whole unit project.',
  '',
  '--base <rev>  the revision the change is read against (default: `@-` in a jj workspace, `HEAD` in a git checkout;',
  '              the environment variable NOTRECODE_TEST_SELECT_BASE wins over that default)',
  '--json        print the selection as JSON instead of one line per test file',
  '--why         also print why: what the answer added beyond the record, each inert path (`comment-only`: a source',
  '              edit that only moved comments or whitespace; `docs-only`: a note or evidence file no traced test',
  '              reads), or the paths that forced a full run',
  '--run         run what it selected with `vitest run`, which records the map again (a full selection runs the whole',
  '              project only with --allow-local or a CI opt-in: with fleet workers it is refused naming the fleet',
  '              command, and without one only the touched and nearest tests run here); no file selected starts no Vitest',
  '              at all, and `0` exits mean that',
  '--allow-local  with --run, run a full unit project here in spite of the fleet guard',
  '--budget <s>  run the files closest to the change until <s> recorded seconds are spent (touched tests and tree guards',
  '              always), and list the rest as `deferred`',
  '--sample-unrecorded  with --budget, treat a record whose unrecorded files alone would cost more than <s> as no record:',
  '              touched tests and the tree guards run first; unrecorded tests of a touched package and what the record',
  '              connects to the change run within the budget, before the sampled rest (`node --run test` passes it)',
  '--wall <s>    bound the whole run to <s> seconds of wall time over the --hosts, split by duration (default 600 when',
  '              --hosts is given); what does not fit is deferred and --why says why each file was selected',
  '--hosts <tsv> the shard hosts file (`<name> <target> <port> <cores> <max-workers> <speed>` per line)',
  '              With --budget or --wall, a change the record cannot carry is never the whole project: its touched',
  '              files and the tree guards run first, then the nearest files until the bound, the rest deferred.',
  '--max-file <s> never run a file whose recorded time is over <s> (default 90); it is deferred and named in `slow`',
  '--file-overhead <s>  what each file costs the budget beyond its recorded time: import, transform, setup (default 0)',
  '--red-before  a file naming one test file a line, the ones earlier gates refused a line for: `--budget` runs them',
  '              right after the tree guards; a missing file changes nothing',
  '--no-refill   leave out the files nothing connects to the change closer than its boot, however much of `--budget` is left;',
  '              `deferred.refill` names those that would have fitted. A change the record cannot carry still fills it',
  '--related     leave out the files that load a changed module and read nothing that moved in it, by name through the',
  '              imports; they are listed as `unrelated`, apart from `deferred`, and their time is not refilled',
  '--durations <results.json>  the recorded times (Vitest results.json of a full run); a file it lacks counts 3 s',
  '--advise      rank the inputs the unit files read by what rerunning them costs when they change, costliest first',
  '              (the read trace beside the record: `tooling/vitest/trace-reads.ts`, written by a recorded run)',
  '--help        print this',
  '',
  'A full run is the answer when the change touches a toolchain file (vitest.config.ts, a package.json, an added lockfile or',
  'a pnpm-lock.yaml edit that reaches Vitest, Vite, TypeScript or pnpm, pnpm-workspace.yaml, tsconfig*.json, .node-version,',
  'tooling/vitest/, or a module the record lists as the unit',
  "project's config or global-setup input), adds a file other than a unit test file, renames or deletes a file, modifies a",
  'file no record names as a module (a data file a test file reads at run time), or when this checkout has no record: no',
  'import graph can see those, so nothing may be carried. A unit test file the record does not know (an added one',
  'included) runs, and is listed as one without a record. Nothing to run is a different answer from a full run, and the',
  'two read differently below.',
].join('\n')

class UsageError extends Schema.TaggedError<UsageError>()('UsageError', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
  override readonly [Runtime.errorReported] = false
}

/** Built up flag by flag while the arguments are read, so its fields stay writable. */
interface Options {
  base?: string | undefined
  json: boolean
  why: boolean
  run: boolean
  allowLocal: boolean
  help: boolean
  budget?: number | undefined
  maxFile: number
  fileOverhead: number
  durations?: string | undefined
  wall?: number | undefined
  hosts?: string | undefined
  advise: boolean
  related: boolean
  redBefore?: string | undefined
  refill: boolean
  sampleUnrecorded: boolean
}

/** `--base <rev>`, `--base=<rev>`, `--json`, `--run`, `--help`; anything else is a usage error, never a silent default. */
const options = Effect.fn('test-select options')(function* (args: ReadonlyArray<string>) {
  const parsed: Options = {
    json: false,
    why: false,
    run: false,
    allowLocal: false,
    help: false,
    maxFile: 90,
    fileOverhead: 0,
    advise: false,
    related: false,
    refill: true,
    sampleUnrecorded: false,
  }
  const seconds = (flag: string, value: string | undefined) => {
    const number = Number(value)
    return value === undefined || !Number.isFinite(number) || number < 0 ? Effect.fail(unknown(`${flag} needs a number of seconds`)) : Effect.succeed(number)
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    if (arg === '--budget' || arg === '--max-file' || arg === '--file-overhead' || arg === '--wall') {
      const value = yield* seconds(arg, args[index + 1])
      if (arg === '--budget') parsed.budget = value
      else if (arg === '--max-file') parsed.maxFile = value
      else if (arg === '--wall') parsed.wall = value
      else parsed.fileOverhead = value
      index += 1
    } else if (arg === '--hosts') {
      const value = args[index + 1]
      if (value === undefined) return yield* unknown('--hosts needs a shard hosts file')
      parsed.hosts = value
      index += 1
    } else if (arg === '--red-before') {
      const value = args[index + 1]
      if (value === undefined) return yield* unknown('--red-before needs a file')
      parsed.redBefore = value
      index += 1
    } else if (arg === '--durations') {
      const value = args[index + 1]
      if (value === undefined) return yield* unknown('--durations needs a results.json path')
      parsed.durations = value
      index += 1
    } else if (arg === '--base') {
      const value = args[index + 1]
      if (value === undefined) return yield* unknown('--base needs a revision')
      parsed.base = value
      index += 1
    } else if (arg.startsWith('--base=')) parsed.base = arg.slice('--base='.length)
    else if (arg === '--json') parsed.json = true
    else if (arg === '--why') parsed.why = true
    else if (arg === '--run') parsed.run = true
    else if (arg === '--allow-local') parsed.allowLocal = true
    else if (arg === '--advise') parsed.advise = true
    else if (arg === '--related') parsed.related = true
    else if (arg === '--no-refill') parsed.refill = false
    else if (arg === '--sample-unrecorded') parsed.sampleUnrecorded = true
    else if (arg === '--help') parsed.help = true
    else return yield* unknown(arg)
  }
  if (parsed.sampleUnrecorded && parsed.budget === undefined)
    return yield* new UsageError({
      message: 'test-select: --sample-unrecorded needs --budget <seconds>',
      hint: 'Add `--budget <seconds>` beside `--sample-unrecorded`, for example `--sample-unrecorded --budget 120`.',
    })

  return parsed
})

const unknown = (arg: string) =>
  new UsageError({
    message: `test-select: unknown argument \`${arg}\``,
    hint: 'Run `node --run test:select --help` for its flags: --base, --json, --why, --run, --allow-local, --budget, --sample-unrecorded, --wall, --hosts, --max-file, --file-overhead, --related, --red-before, --no-refill and --durations.',
  })
/**
 * What the answer adds beyond the record, in the words the `Selection` uses: a change that touches a contributed command
 * or a generated table selects the files that read it, and the line says so, because those files have no recorded edge
 * to the change and a reader would otherwise wonder why they are here.
 */
const added = (selection: Extract<Selection, { _tag: 'Selected' }>) =>
  (selection.added === undefined || selection.added.length === 0 ? '' : `, added: ${selection.added.join(', ')}`) +
  (Array.isReadonlyArrayNonEmpty(selection.inert ?? []) ? `, inert: ${String(selection.inert?.length)} (--why lists them)` : '')

/** What a person reads, and what a `$(...)` in a shell can hand to `vitest`: one path per line. */
const summary = (selection: Selection) =>
  selection._tag === 'Full'
    ? [
        `test-select: the whole unit project runs — ${TestSelectCore.fullReason(selection)}`,
        selection.reason === 'no-record'
          ? 'Record the map once with `node --run test:record`, or run `node --run test:select --run`.'
          : 'Run the whole project: `node --run test:select --run`.',
      ].join('\n')
    : selection.files.length === 0
      ? [
          'test-select: nothing to run — the change touches no unit test file and no module one loaded.',
          'No Vitest process starts; a change that decides nothing is not the same answer as a full run.',
        ].join('\n')
      : [
          `test-select: ${String(selection.files.length)} unit test file(s) from the records (${String(selection.recorded)} recorded, ${String(selection.unrecorded.length)} without a record)${added(selection)}`,
          ...(selection.bounded === undefined
            ? []
            : [
                `test-select: bounded, not the whole project — ${TestSelectCore.fullReason({ _tag: 'Full', reason: selection.bounded.reason, paths: selection.bounded.paths })}`,
              ]),
          ...(selection.estimate === undefined
            ? []
            : [
                `test-select: about ${String(selection.estimate.wallSeconds)} s of wall over ${selection.estimate.hosts.map(host => `${host.name} ${String(host.files)} files ${String(host.seconds)} s`).join(', ')}`,
              ]),
          ...(selection.deferred === undefined
            ? []
            : [
                `test-select: ${String(selection.deferred.files.length)} more deferred (${String(selection.deferred.seconds)} recorded s over the ${String(selection.deferred.budgetSeconds)} s budget${selection.deferred.slow.length > 0 ? `; over the per-file cap: ${selection.deferred.slow.join(', ')}` : ''})`,
              ]),
          ...(selection.unrelated === undefined
            ? []
            : [
                `test-select: ${String(selection.unrelated.files.length)} not related: they load what moved and read none of it (${String(selection.unrelated.seconds)} recorded s, left out)`,
              ]),
          ...selection.files,
        ].join('\n')

/**
 * What a Full selection does on this host, decided from two facts: whether the local opt-in is on (`--allow-local` or a
 * CI opt-in) and whether this machine sends checks to the fleet. The opt-in wins; beside a fleet the whole project is
 * refused and the fleet command named; otherwise only the touched and nearest files run here.
 */
export const fullRunChoice = (input: { readonly allowed: boolean; readonly fleet: boolean }): 'whole' | 'refuse' | 'narrow' =>
  input.allowed ? 'whole' : input.fleet ? 'refuse' : 'narrow'

/**
 * `vitest run` over what was selected, inheriting the terminal, so a reader sees the run itself: the selected files, or
 * the whole `unit` project for a full run. `--experimental.recordDependencies` is passed explicitly, because a run is
 * what refreshes the map the next selection reads — the checkout's config turning it on is a default, not a promise. A
 * selection with no file starts nothing: `vitest run` without a filter is the whole project, which is the one answer an
 * empty selection must never become.
 */
const run = Effect.fn('test-select run')(function* (input: {
  readonly root: string
  readonly selection: Selection
  readonly allowLocal: boolean
  /** Every path the change touched; `selection.paths` alone is only what decided a Full refusal. */
  readonly changed?: ReadonlyArray<string> | undefined
}) {
  if (input.selection._tag === 'Selected' && input.selection.files.length === 0) return 0
  let files: ReadonlyArray<string> = input.selection._tag === 'Selected' ? [...input.selection.files] : []
  if (input.selection._tag === 'Full') {
    const allowed = yield* Orchestrator.allowsLocal(input.allowLocal)
    const choice = fullRunChoice({ allowed, fleet: allowed ? false : yield* Orchestrator.sendsToFleet(input.root) })
    if (choice === 'whole') {
      // The explicit opt-in runs the whole unit project here.
    } else if (choice === 'refuse') {
      yield* Orchestrator.refuseWholeRepo({
        cwd: input.root,
        what: 'A run of every unit test',
        fleet: 'node --run test:remote -- unit --changed --typecheck',
        scoped: 'node --run t -- <test file>',
        allowLocal: input.allowLocal,
      })
    } else {
      const narrowed = yield* ChangedFiles.ofSelection({
        root: input.root,
        selection: input.selection,
        changed: input.changed ?? input.selection.paths,
        guards: 'touched',
      })
      files = narrowed.files
      yield* Console.log(`test-select: ${String(files.length)} touched and nearest unit file(s) run here; ${ChangedFiles.restLine}.`)
      if (files.length === 0) return 0
    }
  }
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          'node',
          [path.join(input.root, 'node_modules/vitest/vitest.mjs'), 'run', '--project', 'unit', '--experimental.recordDependencies', ...files],
          { cwd: input.root, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' },
        ),
      )

      return Number(yield* handle.exitCode)
    }),
  )
})

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const flags = yield* options(yield* (yield* Stdio.Stdio).args)
  if (flags.help) return yield* Console.log(usage)
  const root = path.resolve(import.meta.dirname, '../..')
  if (flags.advise) {
    const rows = yield* adviseRows({ root, flags })
    return yield* Console.log(flags.json ? JSON.stringify(rows) : formatAdvise(rows))
  }
  // `@-` in a jj workspace, `HEAD` in a git checkout: `select` picks that default itself when `--base` names nothing.
  const base = flags.base ?? ((yield* Config.String('NOTRECODE_TEST_SELECT_BASE').pipe(Config.withDefault(''))) || undefined)
  const answer = yield* select({ base, directory: root })
  const bound = flags.budget !== undefined || flags.hosts !== undefined
  // The files nothing that moved reaches leave first: cut before that, the budget spent itself on them and deferred files
  // the change does reach (2026-12-23).
  // A refusal becomes its bounded selection before that too, or nobody knows which of its files are direct tests
  // (2026-12-24, landing 3642: a lockfile patch, 2,921 files deferred and no word on the direct ones).
  const boundedRecord =
    answer.selection._tag === 'Selected' && flags.sampleUnrecorded && flags.budget !== undefined
      ? TestShards.boundedPartialRecord({
          selection: answer.selection,
          changed: answer.changed,
          budgetSeconds: flags.budget,
          unknownSeconds,
        })
      : answer.selection
  const whole = bound && boundedRecord._tag === 'Full' ? yield* boundedOf({ root: answer.root, refused: boundedRecord }) : boundedRecord
  const reached = flags.related && whole._tag === 'Selected' ? yield* related({ answer, selection: whole, flags }) : whole
  const selection = bound && reached._tag === 'Selected' ? yield* budget({ answer, selection: reached, flags }) : reached
  yield* Console.log(flags.json ? JSON.stringify(selection) : summary(selection))
  if (flags.why && !flags.json)
    yield* Console.log(
      whyLines(selection)
        .map(line => `why: ${line}`)
        .join('\n'),
    )
  if (flags.run) yield* (yield* Host).setExitCode(yield* run({ root: answer.root, selection, allowLocal: flags.allowLocal, changed: answer.changed }))
})

const Results = Schema.fromJsonString(
  Schema.Struct({ projects: Schema.Struct({ unit: Schema.Struct({ files: Schema.Record(Schema.String, Schema.Struct({ duration: Schema.Number })) }) }) }),
)

/**
 * `--advise`'s answer: every input the read trace names, ranked by the recorded seconds of the unit files that read it.
 * No trace is a usage error naming the command that writes one, never an empty table.
 */
const adviseRows = Effect.fn('test-select advise')(function* (input: { readonly root: string; readonly flags: Options }) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const traces = yield* traceOf(input.root)
  if (Option.isNone(traces)) {
    return yield* new UsageError({
      message: 'test-select --advise: this checkout has no read trace (node_modules/.vitest/reads.json)',
      hint: 'Run `node --run test:record` (a recorded full unit run) to write it, then ask again.',
    })
  }
  const file = input.flags.durations ?? path.join(input.root, 'node_modules/.vitest/results.json')
  const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))

  const decoded = Schema.decodeUnknownOption(Results)(text)
  const files = Option.isSome(decoded) ? decoded.value.projects.unit.files : {}
  const durations = Record.map(files, entry => entry.duration / 1000)
  return advise({ traces: traces.value, durations })
})

/** What a file without a recorded time counts. */
const unknownSeconds = 3

/** The recorded seconds per unit file; empty for a results file that is missing or does not decode. */
const secondsIn = Effect.fn('test-select durations')(function* (file: string | undefined) {
  const fs = yield* FileSystem.FileSystem
  const results = file === undefined ? Option.none() : Option.flatMap(yield* Effect.option(fs.readFileString(file)), Schema.decodeUnknownOption(Results))

  return new Map(
    Option.match(results, {
      onNone: () => [],
      onSome: value => Object.entries(value.projects.unit.files).map(([test, entry]) => [test, entry.duration / 1000] as const),
    }),
  )
})

/** The selection without the files no moved name reaches (`--related`). */
const related = Effect.fn('test-select related')(function* (input: {
  readonly answer: Effect.Success<ReturnType<typeof select>>
  readonly selection: Extract<Selection, { _tag: 'Selected' }>
  readonly flags: Options
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { root, base } = input.answer
  const record = yield* Effect.orElseSucceed(recordOf(root), Option.none)
  if (Option.isNone(record)) return input.selection
  const seconds = yield* secondsIn(input.flags.durations)
  const jj = yield* Effect.orElseSucceed(fs.exists(path.join(root, '.jj')), () => false)

  return yield* Related.withoutUnrelated({
    root,
    selection: input.selection,
    loaded: record.value.files,
    before: TestSelectCore.textAt({ root, base, jj }),
    secondsOf: file => seconds.get(file) ?? unknownSeconds,
  })
})

/**
 * A refusal (`Full`) as a selection the budget can cut: every unit file, with the refusal named in `bounded` (owner,
 * 2026-12-13: nothing ever selects the whole project).
 */
const boundedOf = Effect.fn('test-select bounded')(function* (input: { readonly root: string; readonly refused: Extract<Selection, { _tag: 'Full' }> }) {
  const universe = yield* TestSelectCore.unitFiles(input.root).pipe(
    Effect.catchTag('PlatformError', error =>
      Effect.fail(
        new TestSelectFailed({
          message: `test-select could not list the unit files: ${error.message}`,
          hint: 'Run node node_modules/vitest/vitest.mjs list --project unit --filesOnly in this checkout to see why.',
        }),
      ),
    ),
  )

  return TestShards.boundedFrom({ refused: input.refused, universe })
})

/**
 * The selection cut to `--budget` and `--wall`, timed by `--durations`. A results file that is missing or does not decode
 * times every file at 3 s: a budget without times still runs the nearest files first, never the whole selection.
 */
const budget = Effect.fn('test-select budget')(function* (input: {
  readonly answer: Effect.Success<ReturnType<typeof select>>
  readonly selection: Extract<Selection, { _tag: 'Selected' }>
  readonly flags: Options
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { selection } = input
  const hosts = input.flags.hosts === undefined ? [] : TestShards.parseHosts(yield* fs.readFileString(input.flags.hosts).pipe(Effect.orElseSucceed(() => '')))
  const seconds = yield* secondsIn(input.flags.durations)
  const redBefore = input.flags.redBefore === undefined ? '' : yield* fs.readFileString(input.flags.redBefore).pipe(Effect.orElseSucceed(() => ''))
  return yield* budgeted({
    selection,
    redBefore: new Set(redBefore.split('\n').filter(file => file !== '')),
    changed: input.answer.changed,
    durations: { seconds, unknownSeconds },
    budgetSeconds: input.flags.budget ?? Infinity,
    wall: Array.isReadonlyArrayEmpty(hosts) ? undefined : { seconds: input.flags.wall ?? 600, hosts },
    maxFileSeconds: input.flags.maxFile,
    fileOverheadSeconds: input.flags.fileOverhead,
    // Without a record that carries the change, nobody knows what connects to it: the budget is filled as before.
    deferOthers: !input.flags.refill && selection.bounded === undefined,
    text: file => fs.readFileString(path.join(input.answer.root, file)).pipe(Effect.orElseSucceed(() => '')),
  })
})

/** One line naming what went wrong, one naming the recovery; both errors report themselves, so the runtime prints once. */
const reported = (error: TestSelectFailed | UsageError) => Effect.andThen(Console.error(`${error.message}\n${error.hint}`), Effect.fail(error))

if (import.meta.main)
  NodeRuntime.runMain(
    program.pipe(
      Effect.catchTag('TestSelectFailed', reported),
      Effect.catchTag('UsageError', reported),
      Effect.provide(Layer.mergeAll(NodeServices.layer, layerNode)),
    ),
  )
