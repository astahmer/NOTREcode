import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host, layerNode } from '@notrecode/host'
import { Array, Config, Console, Effect, FileSystem, Layer, Option, Path, Ref, Runtime, Schema, Stdio } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { Selection } from '@notrecode/project-checks/contracts'
import { budgeted } from '@notrecode/project-checks/test-budget'
import { type FileTrace, select, TestSelectCore, traceOf } from '@notrecode/project-checks/test-select'
import { Tree } from '../composition/tree.ts'
import { FanInGraph, type ImportGraph } from '../fan-in/graph.ts'
import { ChangedFiles } from '../test-remote/changed.ts'
import { configuredWorkers } from '../test-remote/configured.ts'
import { detached } from '../test-remote/detached-main.ts'
import { newestParts, type PartReport } from '../test-remote/detached.ts'
import { allowLocalFrom, queuedRuns } from '../test-remote/route.ts'
import { FleetMap } from './fleet-map.ts'

/**
 * `node --run t [-- files]`: the tests of the edit in hand, on the fleet's hosts when this machine has some configured and
 * in one plain Vitest run here when it has none, with the same last line either way. With files it runs those; without, it
 * asks the selector (`plugins/project-checks/src/test-select.ts`) which unit files the edit affects, from the fleet's test
 * map (`fleet-map.ts`). It differs from `node --run test:select -- --run`, which answers for a landing: the tree guards
 * stay with the gate, a large answer is cut to the closest files instead of run whole, and the last line and the exit
 * code say whether everything affected ran.
 */

/** Exit codes beside Vitest's own: `partial` is green so far, but something affected did not run, or nothing ran. */
const exits = { usage: 2, partial: 3, queued: 75 } as const
/** `test:remote`'s code for hosts that stopped answering before they gave a verdict. */
const unheard = 75

const usage = [
  'node --run t [-- <test file or folder>...] [--base <rev>] [--budget <seconds>] [--allow-local]',
  '',
  'Runs the named unit test files, or the ones your edit affects when none is named.',
  'They run on the fleet workers this machine has configured, on whichever starts them first; with none configured, here.',
  '',
  '--base <rev>   read the edit against <rev> (default: `@-` in a jj workspace, `HEAD` in a git checkout)',
  '--budget <s>   how much recorded test time to run, closest files first (default 20; each file counts 1 s more)',
  '--allow-local  run them on this machine although it has fleet workers (or NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1)',
  '',
  'Exit codes: 0 everything asked for ran and passed; 1 a test failed; 2 bad usage; 3 what ran passed, but not',
  'everything affected ran (or nothing did): never a full pass; 75 queued behind other heavy work, nothing ran.',
  '`node --run` turns every code but 0 into 1: read the last line for which one it was.',
].join('\n')

class UsageError extends Schema.TaggedError<UsageError>()('UsageError', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = exits.usage
  override readonly [Runtime.errorReported] = false
}

/** No host ran the files; the hint says what to do. */
class FleetUnavailable extends Schema.TaggedError<FleetUnavailable>()('FleetUnavailable', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorReported] = false
}

interface Request {
  readonly files: ReadonlyArray<string>
  readonly base: string | undefined
  readonly budgetSeconds: number
  readonly allowLocal: boolean
  readonly help: boolean
}

const parse = Effect.fn('t arguments')(function* (args: ReadonlyArray<string>) {
  const files: Array<string> = []
  let base: string | undefined
  let budgetSeconds = 20
  let allowLocal = false
  let help = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    const value = args[index + 1]
    const refused = (message: string) => new UsageError({ message: `t: ${message}`, hint: 'Run `node --run t -- --help` for what it takes.' })
    if (arg === '--help') help = true
    else if (arg === '--allow-local') allowLocal = true
    else if (arg === '--base') {
      if (value === undefined) return yield* refused('--base needs a revision')
      base = value
      index += 1
    } else if (arg === '--budget') {
      const seconds = Number(value)
      if (value === undefined || !Number.isFinite(seconds) || seconds <= 0) return yield* refused('--budget needs a number of seconds above 0')
      budgetSeconds = seconds
      index += 1
    } else if (arg.startsWith('-')) return yield* refused(`unknown flag \`${arg}\``)
    else files.push(arg)
  }

  return { files, base, budgetSeconds, allowLocal, help } satisfies Request
})

// Vitest also assigns direct children of these two test folders to its system project.
const isSystem = (file: string) => file.endsWith('.system.test.ts') || /^poc\/(?:interop|machine-home-handoff)\/test\/[^/]*\.test\.ts$/u.test(file)

/** What one run starts, and what it leaves out by name. */
export interface Plan {
  readonly files: ReadonlyArray<string>
  /** Affected files over the cap, closest first ones already in `files`. */
  readonly left: ReadonlyArray<string>
  /** System test files the edit or the arguments name: `t` runs unit files only. */
  readonly system: ReadonlyArray<string>
  /** Tests that read the whole tree, left to the gate: they say little about one edit, and one takes up to 25 s. */
  readonly tree?: ReadonlyArray<string> | undefined
  /** Why the answer itself may miss a test: no map, or an edit the map cannot carry. */
  readonly unsure?: string | undefined
  /** A Full selection was narrowed to the touched and nearest tests; the rest is left to CI or the landing gate. */
  readonly rest?: string | undefined
}

/** The unit test files that load a changed module through any chain of imports, and the changed test files. */
const readersOf = (graph: ImportGraph, changed: ReadonlyArray<string>): ReadonlyArray<string> => {
  const importers = new Map<number, Array<number>>()
  graph.imports.forEach((targets, from) => {
    for (const target of targets) {
      const known = importers.get(target)
      if (known === undefined) importers.set(target, [from])
      else known.push(from)
    }
  })
  const seen = new Set(changed.flatMap(path => Option.toArray(Option.fromUndefinedOr(graph.index.get(path)))))
  // A Set visits what is added while it is walked, so this is the whole closure.
  for (const at of seen) for (const from of importers.get(at) ?? []) seen.add(from)
  const setup = graph.setup.some(at => seen.has(at))

  return graph.tests.flatMap(at => (setup || seen.has(at) ? Option.toArray(Option.fromUndefinedOr(graph.modules[at])) : [])).toSorted()
}

/**
 * How many source files a test reads as text before it counts as a reader of the tree. On main's map of 2026-12-23, 53
 * unit files read 129 or more, and the next one reads 55.
 */
const treeReads = 100

/** `packages/kernel/test/hash.test.ts` → `packages/kernel`. */
const packageOf = (file: string) => file.split('/').slice(0, 2).join('/')

/**
 * The selected files that are the gate's: the listed tree guards, and the ones selected only because they read the edited
 * file as text along with the rest of the tree. A guard that loads an edited module of its own package is that module's
 * unit test too (`packages/kernel/test/hash.test.ts`), so it stays with the edit.
 */
const gateFilesIn = (input: {
  readonly guards: ReadonlyArray<string>
  readonly why: Readonly<Record<string, ReadonlyArray<string>>>
  readonly traces: ReadonlyMap<string, FileTrace>
}): ReadonlyArray<string> => {
  const own = (file: string) =>
    (input.why[file] ?? []).some(reason => reason.startsWith('imports ') && packageOf(reason.slice('imports '.length)) === packageOf(file))
  const readers = Object.entries(input.why).flatMap(([file, reasons]) => {
    const sources = input.traces.get(file)?.read.filter(path => /\.tsx?$/u.test(path)).length ?? 0
    return sources >= treeReads && reasons.length > 0 && reasons.every(reason => reason.startsWith('traced ')) ? [file] : []
  })

  return [...input.guards.filter(file => !own(file)), ...readers]
}

const asSelected = (files: ReadonlyArray<string>): Extract<Selection, { _tag: 'Selected' }> => ({
  _tag: 'Selected',
  files,
  recorded: files.length,
  unrecorded: [],
})

/** More unrecorded files than an edit adds: the record is what a few runs here left, not a map. */
const maxUnrecorded = 50

/** The run for one selection against `changed`: the gate's guards are left out unless edited, then the budget cuts it. */
const planFrom = Effect.fn('t plan from')(function* (input: {
  readonly root: string
  readonly changed: ReadonlyArray<string>
  readonly selection: Extract<Selection, { _tag: 'Selected' }>
  readonly budgetSeconds: number
  readonly unsure?: string | undefined
  readonly full?: boolean | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // A guard whose own file was edited is the test in hand; the others read the tree, and the gate runs them.
  const traces = Option.getOrElse(yield* traceOf(input.root), () => new Map<string, FileTrace>())
  const gate = gateFilesIn({ guards: TestSelectCore.treeGuardsIn(input.selection.files), why: input.selection.why ?? {}, traces })
  const guards = new Set(gate.filter(file => !input.changed.includes(file)))
  // The map is main's: it can name a test file this checkout deleted or does not have yet.
  const files = yield* Effect.filter(
    input.selection.files.filter(file => !guards.has(file) && !isSystem(file)),
    file => fs.exists(path.join(input.root, file)),
    { concurrency: 32 },
  )
  const seconds = yield* recordedSeconds(input.root)
  const cut = yield* budgeted({
    selection: { ...input.selection, files, unrecorded: input.selection.unrecorded.filter(file => files.includes(file)) },
    changed: input.changed,
    durations: { seconds, unknownSeconds: 1 },
    budgetSeconds: input.budgetSeconds,
    maxFileSeconds: input.budgetSeconds,
    fileOverheadSeconds: 1,
    text: file => fs.readFileString(path.join(input.root, file)).pipe(Effect.orElseSucceed(() => '')),
  })
  const system = yield* Effect.filter(new Set([...input.changed, ...input.selection.files].filter(isSystem)), file => fs.exists(path.join(input.root, file)))

  return {
    files: cut.files,
    left: cut.deferred?.files ?? [],
    system,
    ...(input.unsure === undefined ? {} : { unsure: input.unsure }),
    ...(input.full === true ? { rest: ChangedFiles.restLine } : {}),
    tree: [...guards].toSorted(),
  } satisfies Plan
})

/**
 * A Full selection locally: the touched test files and the nearest tests, cut as `test:remote --changed` cuts the same
 * answer (`ChangedFiles`), never the whole unit project. The rest is left to CI or the landing gate.
 */
const fullPlan = Effect.fn('t plan full')(function* (input: {
  readonly root: string
  readonly selection: Extract<Selection, { _tag: 'Full' }>
  readonly changed: ReadonlyArray<string>
  readonly budgetSeconds: number
}) {
  const narrowed = yield* ChangedFiles.ofSelection({
    root: input.root,
    selection: input.selection,
    changed: input.changed,
    guards: 'touched',
  })

  return yield* planFrom({
    root: input.root,
    changed: input.changed,
    selection: asSelected(narrowed.files),
    budgetSeconds: input.budgetSeconds,
    full: true,
  })
})

/** The run for the edit against `base`, or `undefined` when nothing was edited. */
const planEdit = Effect.fn('t plan')(function* (input: { readonly root: string; readonly request: Request; readonly hasMap: boolean }) {
  const answer = yield* select({ base: input.request.base, directory: input.root })
  if (Array.isReadonlyArrayEmpty(answer.changed)) return undefined
  if (answer.selection._tag === 'Full')
    return yield* fullPlan({
      root: input.root,
      selection: answer.selection,
      changed: answer.changed,
      budgetSeconds: input.request.budgetSeconds,
    })
  const usable = input.hasMap || answer.selection.unrecorded.length <= maxUnrecorded
  let selection: Extract<Selection, { _tag: 'Selected' }>
  let unsure: string | undefined
  if (!usable) {
    selection = asSelected(readersOf(yield* FanInGraph.tree(input.root), answer.changed))
    unsure = 'selected from the import graph, without the test map'
  } else if (answer.selection._tag === 'Selected') selection = answer.selection
  else {
    selection = TestShards.boundedFrom({ refused: answer.selection, universe: yield* TestSelectCore.unitFiles(input.root) })
    unsure = `${answer.selection.paths.slice(0, 3).join(', ')} can reach any test`
  }

  return yield* planFrom({
    root: input.root,
    changed: answer.changed,
    selection,
    budgetSeconds: input.request.budgetSeconds,
    ...(unsure === undefined ? {} : { unsure }),
  })
})

/** The run for the files and folders a caller names: each must exist, and a system file is named, not run. */
const planNamed = Effect.fn('t named files')(function* (input: { readonly root: string; readonly files: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const found = new Set<string>()
  for (const name of input.files) {
    const absolute = path.resolve(input.root, name)
    const relative = path.relative(input.root, absolute)
    const info = yield* Effect.option(fs.stat(absolute))
    if (Option.isNone(info) || relative.startsWith('..'))
      return yield* new UsageError({ message: `t: no such file here: ${name}`, hint: 'Name a test file or a folder by its path from the repository root.' })
    if (info.value.type !== 'Directory') {
      if (!relative.endsWith('.test.ts'))
        return yield* new UsageError({
          message: `t: ${relative} is not a test file`,
          hint: 'Run `node --run t` with no file: it finds the tests your edit affects.',
        })
      found.add(relative)
      continue
    }
    // Not a recursive read: a test folder can hold `node_modules`, whose workspace links lead back to each other without end.
    const tests = yield* Tree.files({ root: input.root, directory: relative, keep: file => file.endsWith('.test.ts') })
    if (Array.isReadonlyArrayEmpty(tests))
      return yield* new UsageError({ message: `t: no test file under ${name}`, hint: 'Name a test file, or a folder that holds one.' })
    for (const file of tests) found.add(file)
  }
  const files = [...found].toSorted()

  return { files: files.filter(file => !isSystem(file)), left: [], system: files.filter(isSystem) } satisfies Plan
})

const Durations = Schema.fromJsonString(
  Schema.Struct({ projects: Schema.Struct({ unit: Schema.Struct({ files: Schema.Record(Schema.String, Schema.Struct({ duration: Schema.Number })) }) }) }),
)

const recordedSeconds = Effect.fn('t durations')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const decoded = Option.flatMap(yield* Effect.option(fs.readFileString(path.join(root, FleetMap.resultsFile))), Schema.decodeUnknownOption(Durations))

  return new Map(Option.isNone(decoded) ? [] : Object.entries(decoded.value.projects.unit.files).map(([file, row]) => [file, row.duration / 1000] as const))
})

/** Vitest's JSON report, as much as a verdict needs: which files really ran, and how many tests passed. */
const Report = Schema.fromJsonString(
  Schema.Struct({
    numPassedTests: Schema.Number,
    numFailedTests: Schema.Number,
    numTotalTests: Schema.Number,
    testResults: Schema.Array(Schema.Struct({ name: Schema.String })),
  }),
)

export interface Ran {
  readonly exit: number
  readonly files: ReadonlyArray<string>
  readonly passed: number
  readonly failed: number
  readonly total: number
}

interface Verdict {
  readonly exit: number
  readonly line: string
}

const vitest = Effect.fn('t run')(function* (input: { readonly root: string; readonly files: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const root = yield* fs.realPath(input.root)
      const report = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-t-' }), 'report.json')
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          'node',
          [
            path.join(input.root, 'node_modules/vitest/vitest.mjs'),
            'run',
            '--project',
            'unit',
            '--experimental.recordDependencies',
            '--reporter=default',
            '--reporter=./tooling/vitest/load-reporter.ts',
            '--reporter=json',
            `--outputFile.json=${report}`,
            ...input.files,
          ],
          { cwd: input.root, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' },
        ),
      )
      const exit = Number(yield* handle.exitCode)
      const decoded = Option.flatMap(yield* Effect.option(fs.readFileString(report)), Schema.decodeUnknownOption(Report))

      return Option.match(decoded, {
        onNone: (): Ran => ({ exit, files: [], passed: 0, failed: 0, total: 0 }),
        onSome: (value): Ran => ({
          exit,
          files: value.testResults.map(result => path.relative(root, result.name)),
          passed: value.numPassedTests,
          failed: value.numFailedTests,
          total: value.numTotalTests,
        }),
      })
    }),
  )
})

/** What the hosts reported, as the one Vitest run it stands for: a file counts once, from the newest time it was sent. */
const ranOn = (exit: number, reports: ReadonlyArray<PartReport>): Ran => {
  const finished = new Map(
    newestParts(reports).flatMap(part => part.results.flatMap(result => (result.state === 'started' ? [] : [[result.file, result] as const]))),
  )
  const sum = (of: 'passed' | 'failed' | 'skipped') => [...finished.values()].reduce((total, result) => total + (result[of] ?? 0), 0)
  const [passed, failed] = [sum('passed'), sum('failed')]

  return { exit, files: [...finished.keys()], passed, failed, total: passed + failed + sum('skipped') }
}

/** The same files on the hosts' queue: the working copy travels, the output comes back while they run. */
const fleet = Effect.fn('t fleet run')(function* (input: { readonly root: string; readonly files: ReadonlyArray<string> }) {
  const heard = yield* Ref.make<ReadonlyArray<Ran>>([])
  const seconds = Object.fromEntries(yield* recordedSeconds(input.root))
  const code = yield* detached({
    runs: queuedRuns({ project: 'unit', typecheck: false, files: input.files }, seconds),
    // Each run has its own attempts, so the newest is picked inside one run and never across two.
    heard: reports => Ref.update(heard, all => [...all, ranOn(0, reports)]),
  }).pipe(Effect.scoped)
  const all = yield* Ref.get(heard)
  const sum = (of: 'passed' | 'failed' | 'total') => all.reduce((total, ran) => total + ran[of], 0)

  return { exit: code, files: all.flatMap(ran => ran.files), passed: sum('passed'), failed: sum('failed'), total: sum('total') } satisfies Ran
})

const some = (files: ReadonlyArray<string>) => `${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${String(files.length - 5)} more` : ''}`
const count = (amount: number, noun: string) => `${amount.toLocaleString('en-US')} ${noun}${amount === 1 ? '' : 's'}`

/** What an edit's run did not run, for the last line of every verdict; a run of named files selected nothing to leave out. */
const leftNote = (plan: Plan) => {
  if (plan.tree === undefined) return ''
  const over = plan.left.length > 0 ? `${count(plan.left.length, 'affected file')} left out over the cap, ` : ''

  return `; ${over}${count(plan.tree.length, 'affected file')} left to the landing gate`
}

/**
 * The last line and the exit code. `PASS` and 0 mean every planned file ran and nothing affected was left out; anything
 * short of that is `PARTIAL` and 3, whatever Vitest exited with, because Vitest is green about files it never collected.
 */
const verdictOf = (plan: Plan, ran: Ran): Verdict => {
  if (ran.exit === exits.queued) return { exit: exits.queued, line: 't: QUEUED, nothing ran: run the same command again to keep your place' }
  const tests = `${count(ran.files.length, 'file')}, ${count(ran.passed, 'test')} passed`
  if (ran.exit !== 0 || ran.failed > 0) {
    const outside = ran.failed === 0 ? ' (no test failed: read the error above)' : ''
    return {
      exit: ran.exit === 0 ? 1 : ran.exit,
      line: `t: FAILED: ${count(ran.failed, 'test')} failed, ${String(ran.passed)} passed${outside}${leftNote(plan)}`,
    }
  }
  const missing = plan.files.filter(file => !ran.files.includes(file))
  const skipped = ran.total - ran.passed
  const gaps = [
    ...(plan.left.length > 0 ? [`--budget <s> raises the cap`] : []),
    ...(missing.length > 0 ? [`not collected by the unit project: ${some(missing)}`] : []),
    ...(plan.system.length > 0 ? [`system files not run: ${some(plan.system)} (node --run test:remote -- system ${plan.system[0] ?? ''})`] : []),
    ...(plan.unsure === undefined ? [] : [plan.unsure]),
    ...(ran.passed === 0 ? ['no test ran'] : []),
  ]
  const note = skipped > 0 ? `, ${String(skipped)} skipped` : ''

  return Array.isReadonlyArrayEmpty(gaps)
    ? { exit: 0, line: `t: PASS: ${tests}${note}${leftNote(plan)}` }
    : { exit: exits.partial, line: `t: PARTIAL, NOT A FULL PASS: ${tests}${note}${leftNote(plan)}; ${gaps.join('; ')}` }
}

const guardsLine = (tree: ReadonlyArray<string>) =>
  `tree guards: ${count(tree.length, 'file')} left to the landing gate; \`node --run tree:check\` runs the tree rules here`

/** What a test asks of this command without starting Vitest. */
export class AffectedTests {
  static readonly readersOf = readersOf
  static readonly gateFilesIn = gateFilesIn
  static readonly verdictOf = verdictOf
  static readonly ranOn = ranOn
  static readonly planNamed = planNamed
  static readonly fullPlan = fullPlan
}

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const request = yield* parse(yield* (yield* Stdio.Stdio).args)
  if (request.help) return yield* Console.log(usage)
  const root = path.resolve(import.meta.dirname, '../..')
  const host = yield* Host
  const allowed = yield* Config.String('NOTRECODE_TEST_REMOTE_ALLOW_LOCAL').pipe(Config.withDefault(''))
  const { parsed } = yield* configuredWorkers(root)
  // A worker list nobody can read is refused by the fleet run, with what to change: it is never a reason to run here.
  const onFleet = parsed._tag !== 'Unconfigured' && !allowLocalFrom({ flag: request.allowLocal, env: allowed })
  const finish = (verdict: Verdict) => Effect.andThen(Console.log(verdict.line), host.setExitCode(verdict.exit))
  const named = Array.isReadonlyArrayNonEmpty(request.files)
  if (!named) {
    const map = yield* FleetMap.ensure(root)
    yield* Console.log(`t: ${FleetMap.describe(map)}`)
    const plan = yield* planEdit({ root, request, hasMap: map._tag === 'Map' })
    if (plan === undefined)
      return yield* finish({
        exit: exits.partial,
        line: `t: NOTHING RAN: no edit against ${request.base ?? 'the parent revision'}. Name test files, or test your whole stack: node --run t -- --base 'fork_point(@ | main@origin)'`,
      })

    yield* Console.log(`t: ${guardsLine(plan.tree ?? [])}`)
    if (plan.rest !== undefined) yield* Console.log(`t: ${plan.rest}`)
    return yield* finish(yield* execute(root, plan, onFleet))
  }

  return yield* finish(yield* execute(root, yield* planNamed({ root, files: request.files }), onFleet))
})

const execute = Effect.fn('t execute')(function* (root: string, plan: Plan, onFleet: boolean) {
  if (Array.isReadonlyArrayEmpty(plan.files)) {
    const affected = plan.left.length === 0 && plan.system.length === 0 && plan.unsure === undefined
    // An answer from the whole map that names no test is an answer; every other empty run left something open.
    if (affected) return { exit: 0, line: `t: NO TEST AFFECTED: the test map names no other unit file for this edit, so none ran${leftNote(plan)}` }
    return verdictOf(plan, { exit: 0, files: [], passed: 0, failed: 0, total: 0 })
  }
  yield* Console.log(
    `t: running ${count(plan.files.length, 'unit file')}${plan.left.length > 0 ? `, the closest of ${String(plan.files.length + plan.left.length)} affected` : ''}`,
  )

  if (!onFleet) return verdictOf(plan, yield* FleetMap.keepingRows(root, vitest({ root, files: plan.files })))
  const ran = yield* fleet({ root, files: plan.files })
  if (ran.exit === unheard)
    return { exit: exits.partial, line: 't: NOT KNOWN: the hosts stopped answering before the run ended. The same command again joins it' }

  return verdictOf(plan, ran)
})

/** One line naming what went wrong, one naming the recovery; the errors report themselves, so the runtime prints once. */
const reported = <E extends { readonly message: string; readonly hint: string }>(error: E) =>
  Effect.andThen(Console.error(`${error.message}\n${error.hint}`), Effect.fail(error))

if (import.meta.main)
  NodeRuntime.runMain(
    program.pipe(
      Effect.catchTag('TestSelectFailed', reported),
      Effect.catchTag('UsageError', reported),
      Effect.catchTag('DetachedFailure', error => reported(new FleetUnavailable({ message: `t: ${error.message}`, hint: error.hint }))),
      Effect.catchTag('NoHostTakesIt', error =>
        reported(new FleetUnavailable({ message: `t: ${error.message}`, hint: `${error.hint}\nTo run them on this machine: node --run t -- --allow-local` })),
      ),
      Effect.provide(Layer.mergeAll(NodeServices.layer, layerNode, NodeCrypto.layerDigest)),
    ),
  )
