import { Clock, Console, Duration, Effect, FileSystem, Option, Path, Result, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type CacheContext } from '../cache/cache.ts'
import { readTree, type Tree } from '../cache/inputs.ts'
import { gateTask, openCache, passFor, recordPass } from './cache.ts'
import { exitCodes } from './jj.ts'
import type { LandSelection } from './selection.ts'
// The selector itself, not a second copy of its rules: `checks.select` contributes this same implementation, and the
// affected gate must answer exactly what the operation answers. Only the selector is imported — the gate's own path rules
// stay here, so `tooling/land` never depends on the plugin package.
import { type Selection, select } from '../../plugins/project-checks/src/test-select.ts'

/**
 * The gates a land must clear, each read structurally: a process exit code for typecheck, lint, format, docs, the map,
 * features and obvious, and vitest's own JSON report for tests (never a `grep` over human output). A test that failed in
 * the batch and passes alone is `FLAKY_UNDER_LOAD`: the commit is not proven, so the land refuses unless the lead accepts
 * the flake by name.
 */

export class GatesFailed extends Schema.TaggedError<GatesFailed>()('GatesFailed', {
  message: Schema.String,
  hint: Schema.String,
  failures: Schema.Array(Schema.String),
  code: Schema.Int,
}) {}

export interface GateOutcome {
  readonly name: string
  readonly ok: boolean
  readonly millis: number
  readonly detail: string
}

export interface Gate {
  readonly name: string
  readonly command: ReadonlyArray<string>
  readonly timeout: Duration.Input
  readonly hint: string
  /**
   * The repo paths this gate reads. A base that moves without touching any of them leaves the gate's result valid, so a
   * moved base reruns only what it invalidated. Absent means the whole tree: any move invalidates such a gate.
   */
  readonly paths?: ReadonlyArray<string> | undefined
  /**
   * `never` marks a gate the result cache must not serve: one whose verdict depends on more than the tree it is run on
   * (`budget-ratchet` reads two commits). Absent means the gate is a function of its `paths` and may be cached.
   */
  readonly cache?: 'never' | undefined
}

/** What `tsrs --noEmit` and the three lint passes read: a docs-only move cannot invalidate either. */
const codeTrees = [
  'verification/acceptance',
  'verification/evals',
  'deploy',
  'docs/src',
  'docs/test',
  'docs/guide',
  'plugins',
  'apps',
  'packages',
  'poc',
  'verification/src',
  'tooling',
  'vitest.config.ts',
  'tsconfig.json',
  'tsconfig.base.json',
] as const

/** What `oxfmt --check` formats. */
const formattedTrees = ['packages', 'plugins', 'apps', 'verification', 'poc', 'tooling', 'plans', 'deploy', 'README.md', 'AGENTS.md'] as const

/**
 * The repository configuration every gate reads: the dependency set and the workspace catalogs, the workspace layout and
 * the Node pin. None of them is a code tree, and every one of them decides what an installed toolchain is and what a gate
 * therefore finds, so a move through one earns every keyed gate again.
 */
const rootConfig = ['package.json', 'pnpm-workspace.yaml', '.node-version'] as const

/** What `node --run lint` reads on top of the code trees and `rootConfig`: the rule set and the unused-code config. */
const lintConfig = [...rootConfig, '.oxlintrc.json', 'knip.jsonc'] as const

/** What `oxfmt --check` reads on top of the formatted trees and `rootConfig`: the formatter's own configuration. */
const fmtConfig = [...rootConfig, '.oxfmtrc.json'] as const

/** What the generated outputs are generated from: a move that touches none of it leaves the tip's regeneration true. */
const regeneratedFrom = ['packages', 'apps', 'plugins', 'docs', 'verification', 'tooling/regen', 'package.json', 'pnpm-lock.yaml'] as const

/** The projects a verification map row and a `features.json` entry can name. */
const registryTrees = ['apps', 'packages', 'plugins', 'verification'] as const

/**
 * The one file both registry gates read for the operations a row may name. Declared by name, never as the `.agents` tree:
 * a skill edit the gates do not read must leave their result valid.
 */
const featureMapFile = ['.agents/skills/verify-notrecode/references/feature-map.md'] as const

/** What `map --check` reads: the registry trees, plus the feature map its rows cite. */
const mapInputs = [...registryTrees, ...featureMapFile] as const

/** `features:check` reads the registries, the feature map, VISION.md and the catalog front matter under `docs/catalog`. */
const featuresInputs = [...registryTrees, ...featureMapFile, 'VISION.md', 'docs/catalog'] as const

/** What `obvious:check` reads: the CLI, plugin and package surfaces, never the registry itself. */
const obviousTrees = ['apps', 'packages', 'plugins'] as const

/** The five budget files `caps-ratchet` compares, and nothing else. */
const budgetFiles = [
  'apps/web/src/bundle-size.ts',
  'packages/sdk/test/browser-bundle-size.test.ts',
  'plugins/docklayout/test/bundle-size.ts',
  'tooling/knip/caps.json',
  'verification/features/caps.json',
] as const
/**
 * `regen` replaces `docs` plus `sdk` once `node --run regen` exists (chunk A); until then the same coverage runs as two
 * separate checks, as the landing checklist has it.
 */
const gateList = (input: Pick<GatesInput, 'regen' | 'budgetRange'>): ReadonlyArray<Gate> => [
  {
    name: 'budget-ratchet',
    command: ['node', `${import.meta.dirname}/../caps-ratchet/main.ts`, input.budgetRange.base, input.budgetRange.tip],
    timeout: '120 seconds',
    hint: 'Lower the budgets or explain each justified increase in a Budget-Raise: <reason> trailer.',
    paths: budgetFiles,
    // It compares two commits, so no tree of one checkout keys it.
    cache: 'never',
  },
  {
    name: 'typecheck',
    command: ['node', '--run', 'typecheck:all'],
    timeout: '600 seconds',
    hint: 'Fix the type errors it printed.',
    paths: [...codeTrees, ...rootConfig],
  },
  {
    name: 'lint',
    command: ['node', '--run', 'lint'],
    timeout: '900 seconds',
    hint: 'Fix the findings; never raise a cap in tooling/knip/caps.json.',
    paths: [...codeTrees, ...lintConfig],
  },
  {
    name: 'fmt',
    command: ['node', '--run', 'fmt:check'],
    timeout: '300 seconds',
    hint: 'Run `node --run fmt`.',
    paths: [...formattedTrees, ...fmtConfig],
  },
  ...(input.regen
    ? [
        {
          name: 'regen',
          command: ['node', '--run', 'regen', '--', '--check'],
          timeout: '900 seconds',
          hint: 'Run `node --run regen`, then land again; generated files are regenerated, never merged.',
          paths: [...regeneratedFrom, ...rootConfig],
        } satisfies Gate,
      ]
    : [
        {
          name: 'docs',
          command: ['node', 'docs/src/main.ts', 'check'],
          timeout: '600 seconds',
          hint: 'Run `node --run docs:build`.',
          paths: ['docs', 'apps', 'packages', 'tooling/docs', ...rootConfig],
        } satisfies Gate,
        {
          name: 'sdk',
          command: ['node', '--run', 'sdk:gen', '--', '--check'],
          timeout: '300 seconds',
          hint: 'Run `node --run sdk:gen`.',
          paths: ['packages', 'apps', ...rootConfig],
        } satisfies Gate,
      ]),
  {
    name: 'map',
    command: ['node', 'verification/src/scratch/main.ts', 'map', '--check'],
    timeout: '600 seconds',
    hint: 'Run `node --run map -- --fix` for the registry columns, then fill the cells the fix stages as TODO by hand.',
    paths: [...mapInputs, ...rootConfig],
  },
  {
    name: 'features',
    command: ['node', '--run', 'features:check'],
    timeout: '600 seconds',
    hint: 'A features.json names a file it cannot find: update it.',
    paths: [...featuresInputs, ...rootConfig],
  },
  {
    name: 'obvious',
    command: ['node', '--run', 'obvious:check'],
    timeout: '600 seconds',
    hint: 'Run `node --run obvious:check -- --update` or fix the surface it names.',
    paths: [...obviousTrees, ...rootConfig],
  },
]

interface GateSelection {
  /** Gates whose input the moved paths touch: their result has to be earned again. */
  readonly invalidated: ReadonlyArray<Gate>
  /** Gates whose recorded result still holds. */
  readonly reused: ReadonlyArray<Gate>
}

/**
 * Which declared gates one changed-path set invalidates. A gate that declares no paths reads the whole tree, so it is
 * always invalidated; a gate that declares paths is invalidated when a changed path is one of them or lies under one.
 * Matching is on whole segments, so `packages` covers `packages/src/a.ts` and never `packages-other/a.ts`, and there
 * are no globs: a map a person cannot read at a glance is worse than the time it saves. The same ten lines live in
 * `plugins/project-checks/src/paths.ts` on purpose — `tooling/land` must not import a plugin package — and they are
 * duplicated rather than extracted until both call sites stabilise.
 */
const selectGates = (input: { readonly changedPaths: ReadonlyArray<string>; readonly declared: ReadonlyArray<Gate> }): GateSelection => {
  const changed = input.changedPaths.map(path => path.replace(/\/+$/u, '')).filter(path => path.length > 0)
  const covers = (declared: string) => changed.some(file => file === declared || file.startsWith(`${declared}/`))
  const invalidated: Array<Gate> = []
  const reused: Array<Gate> = []
  for (const gate of input.declared) {
    const paths = gate.paths ?? []
    if (paths.length === 0 || paths.some(covers)) invalidated.push(gate)
    else reused.push(gate)
  }
  return { invalidated, reused }
}

interface GateReuse {
  /** The gates the move invalidates, by name, in declaration order. */
  readonly rerun: ReadonlyArray<string>
  /** The outcomes that survive the move unchanged. */
  readonly kept: ReadonlyArray<GateOutcome>
}

/**
 * Which of a finished run's results a moved base invalidates: the gates whose declared paths one of the intervening
 * commits touched run again, and everything else keeps the outcome it already earned. A gate with no recorded outcome
 * has nothing to reuse, so it runs again too — reuse is only ever of a result that exists.
 */
const reusable = (input: {
  readonly previous: ReadonlyArray<GateOutcome>
  readonly movedPaths: ReadonlyArray<string>
  readonly declared: ReadonlyArray<Gate>
}): GateReuse => {
  const recorded = new Set(input.previous.map(outcome => outcome.name))
  const invalidated = new Set(selectGates({ changedPaths: input.movedPaths, declared: input.declared }).invalidated.map(gate => gate.name))
  const rerun = input.declared.filter(gate => invalidated.has(gate.name) || !recorded.has(gate.name)).map(gate => gate.name)
  const again = new Set(rerun)
  return { rerun, kept: input.previous.filter(outcome => !again.has(outcome.name)) }
}

const limited = (text: string, limit = 12) => {
  const lines = text
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => line.trim().length > 0)
  return lines.slice(Math.max(0, lines.length - limit)).join('\n')
}

interface CommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

/** One child process, bounded by a timeout; a timeout kills it and reports `timedOut`, never a code of 0. */
const runCommand = (input: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env?: Record<string, string | undefined> | undefined
  readonly timeout: Duration.Input
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(input.command, [...input.args], { cwd: input.cwd, env: input.env, extendEnv: true }))
      const run = Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))], {
        concurrency: 'unbounded',
      })
      const finished = yield* run.pipe(Effect.timeoutOption(input.timeout))
      return yield* Option.match(finished, {
        onNone: (): Effect.Effect<CommandResult> => Effect.succeed({ code: -1, stdout: '', stderr: '', timedOut: true }),
        onSome: ([code, stdout, stderr]) => Effect.succeed({ code: Number(code), stdout, stderr, timedOut: false }),
      })
    }),
  ).pipe(
    Effect.catchTag('PlatformError', error =>
      Effect.fail(
        new GatesFailed({
          message: `Could not start \`${input.command}\`: ${error.message}`,
          hint: 'Check that the tool is installed and on PATH inside the land workspace.',
          failures: [],
          code: exitCodes.gates,
        }),
      ),
    ),
  )

/** One gate in its own process: the exit code, and the tail of what it printed when it failed. */
const runGateOnce = Effect.fn('gate once run')(function* (input: {
  readonly gate: Gate
  readonly cwd: string
  readonly env?: Record<string, string | undefined> | undefined
}) {
  const [command = '', ...args] = input.gate.command
  const started = yield* Clock.currentTimeMillis
  const result = yield* runCommand({ command, args, cwd: input.cwd, env: input.env, timeout: input.gate.timeout })
  const millis = (yield* Clock.currentTimeMillis) - started

  const ok = result.code === 0 && !result.timedOut
  const detail = ok
    ? ''
    : result.timedOut
      ? `timed out after ${String(input.gate.timeout)}`
      : limited(result.stderr === '' ? result.stdout : `${result.stdout}\n${result.stderr}`)
  return { name: input.gate.name, ok, millis, detail } satisfies GateOutcome
})

/** The tree as content ids, or `None` when git cannot read it: a cache that cannot key a gate never skips it. */
const treeAt = (cwd: string) =>
  readTree(cwd).pipe(
    Effect.map(Option.some),
    Effect.orElseSucceed(() => Option.none<Tree>()),
  )

/**
 * One gate with the shared result cache asked first: a pass a trusted key signed for exactly this tree, on this OS and
 * architecture, skips the process and reports `cached <key> from <machine>`; a fresh pass is written back only when the
 * inputs did not move while it ran, because a pass for other bytes proves nothing. A gate with no key, a failing gate and
 * a cache this machine cannot use all fall through to the process. A context with `read: false` (`--no-cache`) skips the
 * lookup and still records: forcing one run must not cost the next land the pass it earned.
 */
const runGate = Effect.fn('gate run')(function* (input: {
  readonly gate: Gate
  readonly cwd: string
  readonly env?: Record<string, string | undefined> | undefined
  readonly cache?: CacheContext | undefined
}) {
  const cache = input.cache
  if (cache === undefined || gateTask(input.gate) === undefined) return yield* runGateOnce(input)
  const before = yield* treeAt(input.cwd)
  if (Option.isNone(before)) return yield* runGateOnce(input)
  if (cache.read) {
    const pass = yield* passFor({ gate: input.gate, tree: before.value, context: cache })
    if (Option.isSome(pass)) {
      const line = `cached ${pass.value.key.slice(0, 12)} from ${pass.value.machine}`
      yield* Console.log(line)
      return { name: input.gate.name, ok: true, millis: 0, detail: line } satisfies GateOutcome
    }
  }
  const outcome = yield* runGateOnce(input)
  if (!outcome.ok) return outcome
  const after = yield* treeAt(input.cwd)
  if (Option.isNone(after)) return outcome
  const stable = after.value.size === before.value.size && [...after.value].every(([file, id]) => before.value.get(file) === id)
  if (!stable) return outcome
  yield* recordPass({ gate: input.gate, tree: after.value, context: cache, millis: outcome.millis, log: '' })

  return outcome
})

const assertionSchema = Schema.Struct({
  fullName: Schema.String,
  status: Schema.String,
  failureMessages: Schema.optional(Schema.Array(Schema.String)),
})

const fileResultSchema = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  assertionResults: Schema.Array(assertionSchema),
})

/** vitest's `--reporter=json` report, the only thing a land reads about a test run. */
export const testReportSchema = Schema.Struct({
  success: Schema.Boolean,
  numTotalTests: Schema.Number,
  numFailedTests: Schema.Number,
  testResults: Schema.Array(fileResultSchema),
})

type TestReport = typeof testReportSchema.Type

interface TestRun {
  readonly label: string
  readonly report: TestReport
  readonly failedFiles: ReadonlyArray<string>
  readonly millis: number
}

/** Files with a failed assertion, or with a suite-level failure (an import that throws) and no assertion results. */
const failingFilesOf = (report: TestReport): ReadonlyArray<string> =>
  report.testResults.filter(file => file.status !== 'passed' || file.assertionResults.some(assertion => assertion.status === 'failed')).map(file => file.name)

const failureLinesOf = (report: TestReport): ReadonlyArray<string> =>
  report.testResults.flatMap(file =>
    file.assertionResults
      .filter(assertion => assertion.status === 'failed')
      .map(assertion => `${file.name}: ${assertion.fullName}\n${limited((assertion.failureMessages ?? []).join('\n'), 6)}`),
  )

/** `n/m tests passed`, the only test number a land reports. */
const describeReport = (report: TestReport) => `${report.numTotalTests - report.numFailedTests}/${report.numTotalTests} tests passed`

/** One vitest invocation, structurally: the JSON report or a loud refusal, never an exit code alone. */
const runVitest = (input: {
  readonly cwd: string
  readonly env?: Record<string, string | undefined> | undefined
  readonly label: string
  readonly args: ReadonlyArray<string>
  readonly timeout: Duration.Input
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const scratch = yield* fs.makeTempDirectoryScoped()
      const reportFile = path.join(scratch, 'report.json')
      const started = yield* Clock.currentTimeMillis
      const result = yield* runCommand({
        command: 'pnpm',
        args: ['exec', 'vitest', ...input.args, '--reporter=json', `--outputFile=${reportFile}`],
        cwd: input.cwd,
        env: input.env,
        timeout: input.timeout,
      })
      const millis = (yield* Clock.currentTimeMillis) - started
      const written = yield* fs.exists(reportFile)
      if (!written) {
        return yield* new GatesFailed({
          message: `\`vitest ${input.label}\` wrote no JSON report and exited ${result.code}${result.timedOut ? ' (timed out)' : ''}.`,
          hint: `Run \`pnpm exec vitest ${input.args.join(' ')}\` in ${input.cwd} to see its own error.`,
          failures: [limited(result.stderr === '' ? result.stdout : result.stderr)],
          code: exitCodes.gates,
        })
      }
      const text = yield* fs.readFileString(reportFile)
      const report = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(testReportSchema))(text).pipe(
        Effect.mapError(
          error =>
            new GatesFailed({
              message: `\`vitest ${input.label}\` wrote a report this tool cannot read: ${error.message}`,
              hint: 'A vitest upgrade may have changed the JSON reporter; keep the report fields this tool decodes in sync.',
              failures: [limited(text, 4)],
              code: exitCodes.gates,
            }),
        ),
      )

      return { label: input.label, report, failedFiles: failingFilesOf(report), millis } satisfies TestRun
    }),
  )

const relativeTo = (cwd: string, file: string) => (file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file)

/** What a single-file rerun still reports as failing: empty means the file passes alone. */
const runVitestFailures = (run: TestRun) => (run.failedFiles.length === 0 ? [] : failureLinesOf(run.report))

/**
 * A failure in the batch is a `FLAKY_UNDER_LOAD` when the file passes alone; anything that still fails alone is a red
 * land. `rerun` returns the failures the isolated run reported (empty: it passed).
 */
const classifyReruns = Effect.fn('classify reruns')(function* <E, R>(input: {
  readonly failedFiles: ReadonlyArray<string>
  readonly rerun: (file: string) => Effect.Effect<ReadonlyArray<string>, E, R>
}) {
  const flaky: Array<string> = []
  const stillFailing: Array<string> = []
  for (const file of input.failedFiles) {
    const failures = yield* input.rerun(file)
    yield* Console.error(`land: ${file} failed in the batch; alone it ${failures.length === 0 ? 'passes' : 'still fails'}`)
    if (failures.length === 0) flaky.push(file)
    else stillFailing.push(...failures)
  }

  return { flaky, stillFailing }
})

interface TestsInput {
  readonly cwd: string
  readonly env?: Record<string, string | undefined> | undefined
  /** The test paths the lead typed on the command line. */
  readonly files: ReadonlyArray<string>
  /** Files the stack changed, for `vitest related`. Empty skips the affected run. */
  readonly changedFiles: ReadonlyArray<string>
  readonly acceptFlaky: boolean
  /** Which projects run here, which tests always run, and where the heavy suites went. */
  readonly selection: LandSelection
  /** The commits the stack sits between: `base` is the revision the selection reads the stack against. */
  readonly budgetRange: { readonly base: string; readonly tip: string }
  /**
   * A recheck after `main@origin` moved: the record was written on the base that just moved, so every `unit` file runs
   * again rather than the files the move touched.
   */
  readonly recheck?: boolean | undefined
  readonly timeout?: Duration.Input | undefined
}

interface TestsOutcome {
  readonly outcomes: ReadonlyArray<GateOutcome>
  readonly flaky: ReadonlyArray<string>
}

/**
 * What the affected gate runs, decided before any Vitest child starts: the selector's files, the whole `unit` project,
 * a `vitest related` guess, or an explicit skip. `why` is the receipt a lead reads.
 */
type AffectedPlan =
  | { readonly kind: 'related'; readonly files: ReadonlyArray<string>; readonly why: string }
  | { readonly kind: 'selected'; readonly files: ReadonlyArray<string>; readonly why: string }
  | { readonly kind: 'full'; readonly why: string }
  | { readonly kind: 'none'; readonly why: string }

/** The one flag every real `unit` run carries: it rewrites the record the affected gate selects from. */
const recordDependencies = '--experimental.recordDependencies'

const testArgs = (input: {
  readonly mode: 'related' | 'run'
  readonly files: ReadonlyArray<string>
  readonly projects: ReadonlyArray<string>
  readonly extra: ReadonlyArray<string>
}) => {
  const filters = input.projects.flatMap(project => ['--project', project])
  return input.mode === 'related'
    ? ['related', ...input.files, '--run', ...filters, '--passWithNoTests', ...input.extra, recordDependencies]
    : ['run', ...input.files, ...filters, ...input.extra, recordDependencies]
}

/**
 * What the affected gate covers, from the answer `checks.select` gave: its files minus the ones the batch already runs
 * (an exact path match — the batch names a path the lead typed, the selector names one relative to the checkout, and
 * deciding that `./x` and `x` are the same file is not this gate's call), every `unit` file when it answered `Full`, and
 * an explicit skip when nothing is left. `why` is the receipt: it says which selector answered and what made its answer
 * unusable, in the lead's words.
 */
const affectedPlan = (input: { readonly selection: Selection; readonly alreadyRunning: ReadonlyArray<string>; readonly base: string }): AffectedPlan => {
  if (input.selection._tag === 'Full') {
    const named = input.selection.paths
    const paths = named.length === 0 ? '' : `: ${named.slice(0, 3).join(', ')}${named.length > 3 ? ` and ${named.length - 3} more` : ''}`
    return { kind: 'full', why: `— every unit file, because checks.select chose a full run (${input.selection.reason})${paths}` }
  }
  const running = new Set(input.alreadyRunning)
  const files = input.selection.files.filter(file => !running.has(file))
  const added = input.selection.added === undefined || input.selection.added.length === 0 ? '' : `, plus ${input.selection.added.join(', ')}`
  if (files.length === 0) return { kind: 'none', why: 'checks.select selected no unit file this batch does not already run' }
  return { kind: 'selected', files, why: `selected by checks.select against ${input.base}${added}` }
}

/** `NOTRECODE_LAND_SELECT_UNIT=0`: the diagnostic opt-out, for comparing this gate with the `vitest related` one. */
const selectionOptedOut = (env: Record<string, string | undefined> | undefined) => env?.['NOTRECODE_LAND_SELECT_UNIT'] === '0'

/** The one field `hasSelector` reads, decoded: every other key of a manifest is none of the land's business. */
const SelectorManifest = Schema.Struct({ scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) })

/** A manifest the land could not read as one: the gate fails naming the file, never a quiet `vitest related`. */
const unreadableManifest = (file: string, reason: string) =>
  new GatesFailed({
    message: `Could not read ${file}: ${reason}`,
    hint: `Fix ${file} so it is one JSON object: the land reads \`scripts.test:select\` from it to decide which tests to run.`,
    failures: [file],
    code: exitCodes.gates,
  })

/**
 * Whether this checkout has a selector at all: the `test:select` script is what makes a checkout a notrecode one, so a
 * fixture, a bench repository or any other checkout keeps `vitest related` instead of failing on a tool it does not have.
 * A manifest this checkout does have and cannot read is a gate failure naming it: reading that as "no selector" would
 * change which tests a land runs, and say only `vitest related`.
 */
const hasSelector = Effect.fn('has selector')(function* (cwd: string): Effect.fn.Return<boolean, GatesFailed, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(cwd, 'package.json')
  const text = yield* fs
    .readFileString(file)
    .pipe(
      Effect.catchTag('PlatformError', error =>
        error.reason._tag === 'NotFound' ? Effect.succeed(undefined) : Effect.fail(unreadableManifest(path.relative(cwd, file), error.message)),
      ),
    )
  if (text === undefined) return false
  const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(SelectorManifest))(text).pipe(
    Effect.mapError(error => unreadableManifest(path.relative(cwd, file), error.message)),
  )

  return manifest.scripts?.['test:select'] !== undefined
})

/**
 * The affected gate's plan. Three rules, in the order a lead needs them: a base that moved under the gates invalidates
 * every record the selection was read from, so the recheck runs every `unit` file; a checkout without `test:select` (or
 * with `NOTRECODE_LAND_SELECT_UNIT=0`) keeps `vitest related`; otherwise the recorded selection answers, and a refusal no
 * record can carry — a toolchain file, an added, deleted or renamed path, no record at all, a selector that cannot read
 * the checkout — runs every `unit` file and says why.
 */
const planFor = Effect.fn('plan for')(function* (
  input: TestsInput,
): Effect.fn.Return<AffectedPlan, GatesFailed, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> {
  if (input.recheck === true) return { kind: 'full', why: '— every unit file, because the base moved under the recorded map' } satisfies AffectedPlan
  if (selectionOptedOut(input.env) || !(yield* hasSelector(input.cwd)))
    return { kind: 'related', files: input.changedFiles, why: 'selected by vitest related' } satisfies AffectedPlan
  const answer = yield* Effect.result(select({ directory: input.cwd, base: input.budgetRange.base }))

  if (Result.isFailure(answer))
    return { kind: 'full', why: `— every unit file, because checks.select could not answer (${answer.failure.message})` } satisfies AffectedPlan
  return affectedPlan({
    selection: answer.success.selection,
    alreadyRunning: [...input.files, ...input.selection.alwaysRun],
    base: answer.success.base.slice(0, 12),
  })
})

/**
 * The batch the lead asked for, plus the always-run tests, plus what the affected gate selects for what the stack
 * touched: `checks.select`'s recorded files where the checkout has a selector, `vitest related` where it does not. A
 * failing file is rerun alone: it passes alone, it is `FLAKY_UNDER_LOAD` and, unless accepted, the land refuses; it fails
 * alone, the land is red. No arm here picks `system` or acceptance files: those are the heavy gate's.
 */
const runTests = Effect.fn('tests run')(function* (input: TestsInput) {
  const timeout = input.timeout ?? '3600 seconds'
  // The plan is read before any child runs: every run below carries `--experimental.recordDependencies`, so a batch that
  // ran first would rewrite the record with the few files it touched and every other file would read as unrecorded.
  const plan = input.changedFiles.length === 0 && input.recheck !== true ? undefined : yield* planFor(input)
  const batch = yield* runVitest({
    cwd: input.cwd,
    env: input.env,
    label: input.files.length > 0 ? `lead paths (${input.files.length})` : 'batch',
    args: testArgs({ mode: 'run', files: [...input.files, ...input.selection.alwaysRun], projects: input.selection.projects, extra: [] }),
    timeout,
  })
  const selected =
    plan === undefined || plan.kind === 'none'
      ? undefined
      : yield* runVitest({
          cwd: input.cwd,
          env: input.env,
          label: plan.kind === 'related' ? 'related' : 'selection',
          args: testArgs({
            mode: plan.kind === 'related' ? 'related' : 'run',
            files: plan.kind === 'full' ? [] : plan.files,
            projects: input.selection.projects,
            extra: [],
          }),
          timeout,
        })
  const failed = [
    ...new Set([...batch.failedFiles.map(file => relativeTo(input.cwd, file)), ...(selected?.failedFiles ?? []).map(file => relativeTo(input.cwd, file))]),
  ]
  const outcomes: Array<GateOutcome> = [
    { name: 'tests', ok: batch.failedFiles.length === 0, millis: batch.millis, detail: describeReport(batch.report) },
    ...(plan === undefined
      ? []
      : [
          plan.kind === 'none' || selected === undefined
            ? ({ name: 'affected', ok: true, millis: 0, detail: `skipped: ${plan.why}` } satisfies GateOutcome)
            : ({
                name: 'affected',
                ok: selected.failedFiles.length === 0,
                millis: selected.millis,
                detail: `${describeReport(selected.report)}, ${selected.report.testResults.length} file(s) ${plan.why}`,
              } satisfies GateOutcome),
        ]),
  ]
  if (failed.length === 0) return { outcomes, flaky: [] } satisfies TestsOutcome
  const { flaky, stillFailing } = yield* classifyReruns({
    failedFiles: failed,
    rerun: file =>
      Effect.map(
        runVitest({
          cwd: input.cwd,
          env: input.env,
          label: `rerun ${file}`,
          args: testArgs({ mode: 'run', files: [file], projects: input.selection.projects, extra: [] }),
          timeout,
        }),
        rerun => {
          const failures = runVitestFailures(rerun)
          return failures
        },
      ),
  })
  if (stillFailing.length > 0) {
    return yield* new GatesFailed({
      message: `${stillFailing.length} test failure(s) reproduce outside the batch load.`,
      hint: 'Fix them: this is a red land, not a flake. Running the file alone (`pnpm exec vitest run <file>`) shows the same failure.',
      failures: stillFailing,
      code: exitCodes.gates,
    })
  }
  if (flaky.length > 0 && !input.acceptFlaky) {
    return yield* new GatesFailed({
      message: `FLAKY_UNDER_LOAD: ${flaky.length} file(s) failed in the batch and passed alone.`,
      hint: 'The commit is not proven under load. Rerun the land on a quieter machine, or pass --accept-flaky to land anyway and record it.',
      failures: flaky.map(file => `FLAKY_UNDER_LOAD ${file}`),
      code: exitCodes.gates,
    })
  }

  return { outcomes, flaky } satisfies TestsOutcome
})

interface GatesInput extends TestsInput {
  readonly regen: boolean
  /** `false` forces every gate to run; absent reads `--no-cache` off the land's own command line. */
  readonly cache?: boolean | undefined
}

/** `--no-cache` on the land's own command line: every gate runs as a process, and the pass it earns is still written back. */
const cacheEnabled = (args: ReadonlyArray<string>) => !args.includes('--no-cache')

/**
 * The cache this run reads and writes, or `undefined` when this machine has none: a machine whose enrolled keys do not
 * decode runs cold rather than failing a land over an optimisation. `--no-cache` (or `input.cache: false`) keeps the
 * context and turns only its reads off, so the pass the run earns is still written back for the next land.
 */
const cacheOf = Effect.fn('cache of')(function* (input: GatesInput) {
  const stdio = yield* Stdio.Stdio
  const read = input.cache !== false && cacheEnabled(yield* stdio.args)
  const opened = yield* openCache({ cwd: input.cwd })

  return Option.getOrUndefined(Option.map(opened, cache => ({ ...cache, read: cache.read && read }) satisfies CacheContext))
})

interface GatesOutcome {
  readonly outcomes: ReadonlyArray<GateOutcome>
  readonly flaky: ReadonlyArray<string>
}

const isSystemFile = (file: string) => file.endsWith('.system.test.ts')

interface HeavyPlan {
  readonly gates: ReadonlyArray<Gate>
  /** What the lead is told: which system files run, and how many this land leaves to main. Empty when system runs here. */
  readonly note: string
}

/**
 * The system files a land sends to the remote workers: the ones the stack added or edited, plus the ones the lead typed.
 * No record says which system file a source change reaches (`checks.select` answers for `unit` files alone), so the rest
 * are left to the system run on main and counted out loud. `known` is every file of the checkout, `undefined` when it
 * cannot be listed.
 */
const heavyPlan = (input: {
  readonly heavy: LandSelection['heavy']
  readonly files: ReadonlyArray<string>
  readonly known: ReadonlyArray<string> | undefined
}): HeavyPlan => {
  if (input.heavy !== 'remote') return { gates: [], note: '' }
  const files = [...new Set(input.files.filter(isSystemFile))].toSorted()
  const chosen = new Set(files)
  const rest = input.known?.filter(file => isSystemFile(file) && !chosen.has(file)).length
  const left = `${rest === undefined ? 'every other system file is' : `${rest} system file(s) are`} left to the system run on main`
  if (files.length === 0)
    return {
      gates: [],
      note: `land: no remote-system gate. System files this stack changed: 0; files that only depend on the change run after the push (${left}).`,
    }

  return {
    gates: [
      {
        name: 'remote-system',
        command: ['node', '--run', 'test:remote', '--', 'system', ...files],
        timeout: '3600 seconds',
        hint: 'Configure the workers (verification/README.md), or pass --local-heavy to run system here, or --no-push to land nothing.',
      },
    ],
    note: `land: system files this stack changed or the lead named: ${files.length} run; files that only depend on the change run after the push (${left}).`,
  }
}

/** `heavyPlan` for this checkout: a system file the stack deleted is no file to run. */
const heavyPlanFor = Effect.fn('heavy plan for')(function* (input: GatesInput) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (input.selection.heavy !== 'remote') return heavyPlan({ heavy: input.selection.heavy, files: [], known: undefined })
  const changed = yield* Effect.filter(input.changedFiles.filter(isSystemFile), file => fs.exists(path.join(input.cwd, file)))
  const tree = yield* treeAt(input.cwd)

  return heavyPlan({
    heavy: input.selection.heavy,
    files: [...input.files.map(file => path.normalize(file)), ...changed],
    known: Option.getOrUndefined(Option.map(tree, files => [...files.keys()])),
  })
})

/** Every gate, then the tests: static gates run three at a time, their output printed in a fixed order. */
const runAll = Effect.fn('all run')(function* (input: GatesInput) {
  const gates = gateList(input)
  const cache = yield* cacheOf(input)
  if (input.selection.notice !== '') yield* Console.error(input.selection.notice)
  const outcomes = yield* Effect.forEach(gates, gate => runGate({ gate, cwd: input.cwd, env: input.env, cache }), { concurrency: 3 })
  const failed = outcomes.filter(outcome => !outcome.ok)
  if (failed.length > 0) {
    return yield* new GatesFailed({
      message: `${failed.length} of ${outcomes.length} gates failed: ${failed.map(outcome => outcome.name).join(', ')}.`,
      hint: 'Fix each one; the land never pushes a red tree. `--no-push` leaves the work here if you only wanted the report.',
      failures: failed.map(outcome => `${outcome.name}: ${outcome.detail}`),
      code: exitCodes.gates,
    })
  }
  const tests = yield* runTests(input)
  const plan = yield* heavyPlanFor(input)
  if (plan.note !== '') yield* Console.error(plan.note)
  const heavy = yield* Effect.forEach(plan.gates, gate => runGate({ gate, cwd: input.cwd, env: input.env }), {
    concurrency: 1,
  })
  const heavyFailed = heavy.filter(outcome => !outcome.ok)
  if (heavyFailed.length > 0) {
    return yield* new GatesFailed({
      message: `${heavyFailed.map(outcome => outcome.name).join(', ')} failed.`,
      hint: 'The unit half is green; the system suite is not. Fix it, or rerun with --no-push to keep the work here.',
      failures: heavyFailed.map(outcome => `${outcome.name}: ${outcome.detail}`),
      code: exitCodes.gates,
    })
  }

  return { outcomes: [...outcomes, ...tests.outcomes, ...heavy], flaky: tests.flaky } satisfies GatesOutcome
})

/**
 * What a land runs when main moved during the gates: rerun the gates the move invalidated, keep the results it did not
 * touch, and run the tests again. The tests are the one thing every move invalidates — any file in the tree can be
 * affected by it — so their related set grows by the moved paths instead of being reused.
 */
const runAgain = Effect.fn('again run')(function* (
  input: GatesInput & { readonly previous: ReadonlyArray<GateOutcome>; readonly movedPaths: ReadonlyArray<string> },
) {
  const gates = gateList(input)
  const cache = yield* cacheOf(input)
  const rerun = new Set(reusable({ previous: input.previous, movedPaths: input.movedPaths, declared: gates }).rerun)
  const earned = yield* Effect.forEach(
    gates.filter(gate => rerun.has(gate.name)),
    gate => runGate({ gate, cwd: input.cwd, env: input.env, cache }),
    {
      concurrency: 3,
    },
  )
  const failed = earned.filter(outcome => !outcome.ok)
  if (failed.length > 0) {
    return yield* new GatesFailed({
      message: `${failed.length} of ${rerun.size} gate(s) failed once ${input.movedPaths.length} path(s) landed on the base: ${failed.map(outcome => outcome.name).join(', ')}.`,
      hint: 'Land again once the findings are fixed; the land never pushes a tree it did not prove against the base it pushes onto.',
      failures: failed.map(outcome => `${outcome.name}: ${outcome.detail}`),
      code: exitCodes.gates,
    })
  }
  const byName = new Map([...input.previous, ...earned].map(outcome => [outcome.name, outcome] as const))
  const merged = gates.flatMap(gate => {
    const outcome = byName.get(gate.name)
    return outcome === undefined ? [] : [outcome]
  })
  const tests = yield* runTests({ ...input, changedFiles: [...new Set([...input.changedFiles, ...input.movedPaths])], recheck: true })

  return { outcomes: [...merged, ...tests.outcomes], flaky: tests.flaky } satisfies GatesOutcome
})

/** Every gate this tool runs, in one namespace: definitions, the runner, report parsing and flakes. */
export const Gates = {
  gateList,
  selectGates,
  reusable,
  runCommand,
  hasSelector,
  failingFilesOf,
  describeReport,
  runVitest,
  classifyReruns,
  runTests,
  affectedPlan,
  heavyPlan,
  heavyPlanFor,
  runAll,
  runAgain,
  runGate,
  cacheEnabled,
} as const
