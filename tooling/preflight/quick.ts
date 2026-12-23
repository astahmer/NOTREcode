import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Config, Console, Effect, FileSystem, Option, Path, Runtime, Schema, Stdio, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { treeGuards } from '@notrecode/project-checks/tree-guards'
import { GateSteps } from '../land-queue/gate-steps.ts'
import { LintAll, type LintStep, type StepOutcome } from '../lint-all/main.ts'
import { Preflight } from './main.ts'

/**
 * `node --run preflight:quick`: the check a line passes before it may enter the landing queue. Every static step the
 * change can reach (the gate's own `GateSteps.plan`), each lint step on its own, and the source-rule tests, side by side,
 * each to its end, and one list of everything red. Workers are capped: a gate can be running on the same host. 459 of the
 * 511 refused gates of 2026-12-15 to 12-22 were red on one of these. The verdict follows the gate: what the lander regenerates by itself never fails it,
 * so `regen` and `map` do not run here. They took the processors from the rule tests, which then ran out of time. Only a
 * red `features` needs them: the lander repairs an operation the feature map does not list yet, and nothing else in it.
 *
 * `--base <rev>` names the revision the change is read against (default: where HEAD left origin/main); `--json <file>`
 * writes the verdict for the enqueue; `--concurrency <n>` bounds the steps running at once (default 3); `--only <a,b>`
 * runs just those steps, whatever changed. Exit: 0 green, 1 red, 2 not checked (nothing is red, but a rule test
 * ran out of time or the tree rules judged nothing; or git could not answer): never a pass.
 */

/** Builds, dev servers, process tests and tests that boot the CLI or the built-in plugins among the tree guards: seconds each, and not source rules. They stay at the gate. */
const slowGuards: ReadonlySet<string> = new Set([
  'apps/cli/test/contract.test.ts',
  'apps/cli/test/entry-chunk.test.ts',
  'apps/cli/test/render-parity.test.ts',
  'apps/cli/test/thin-import-graph.test.ts',
  'apps/web/test/boot-preload.test.ts',
  'apps/web/test/styles.test.ts',
  'apps/web/test/vite-optimize-deps.test.ts',
  'plugins/docklayout/test/bundle-budget.test.ts',
  'packages/runtime/test/builtins.test.ts',
  'packages/sdk/test/browser-bundle-size.test.ts',
])

/** Its rules are what the `tree-rules` step prints, without a test runner around them. */
const treeRulesTest = 'tooling/tree-rules/test/tree-rules.test.ts'
const ruleTests = treeGuards.filter(file => !slowGuards.has(file) && file !== treeRulesTest).map(file => file.replace(/\/\*\.test\.ts$/u, '/'))

const oxfmtReads = /\.(?:[cm]?[jt]sx?|jsonc?|md|ya?ml|css|html|toml)$/u
const oxfmtTrees = /^(?:(?:packages|plugins|apps|verification|poc|tooling|plans|deploy)\/|README\.md$|AGENTS\.md$)/u

/** The steps for one change. `rules` replaces the vitest run of the rule tests with a command that reports the same way. */
const quickSteps = (input: {
  readonly changed: ReadonlyArray<string>
  readonly deleted: ReadonlyArray<string>
  readonly oxlintMoved?: boolean | undefined
  readonly rules?: ReadonlyArray<string> | undefined
}): ReadonlyArray<LintStep> => {
  const plan = GateSteps.plan(input)
  const reached = (name: string) => plan.steps.some(step => step === name)
  const deleted = new Set(input.deleted)
  // A toolchain or formatter change formats the whole tree, as the gate does.
  const formatted =
    input.changed.length === 0 || input.changed.some(file => GateSteps.toolchain.has(file)) || input.changed.includes('.oxfmtrc.json')
      ? []
      : input.changed.filter(file => !deleted.has(file) && oxfmtTrees.test(file) && oxfmtReads.test(file))
  const step = (name: string) => Preflight.steps.filter(each => each.name === name)
  const fmt: ReadonlyArray<LintStep> =
    formatted.length === 0
      ? step('fmt')
      : [{ name: 'fmt', command: ['node_modules/.bin/oxfmt', '--check', '--no-error-on-unmatched-pattern', '--config', '.oxfmtrc.json', ...formatted] }]
  // `boundaries` is the vitest run of tooling/plugin-boundaries/test, whose rules the tree rules and the rule tests hold.
  const lintNames = plan.lintSteps.filter(name => name !== 'boundaries')
  const lint = reached('lint')
    ? LintAll.selectSteps({ names: lintNames, files: plan.oxlintFiles ?? [] }).map(each =>
        each.name === 'oxlint' ? { ...each, command: [...each.command, '--threads=4'] } : each,
      )
    : []

  return [
    // Longest first: they decide when the run ends.
    ...(reached('typecheck') ? step('typecheck') : []),
    // A minute each instead of ten seconds: these read the whole tree, and one that runs out of time on a busy host hides its red.
    { name: 'rules', command: input.rules ?? ['node_modules/.bin/vitest', 'run', '--project', 'unit', '--maxWorkers=4', '--testTimeout=60000', ...ruleTests] },
    ...lint,
    ...(reached('features') ? step('features') : []),
    ...(reached('fmt') ? fmt : []),
    ...step('agents'),
    // The composition guards are among these rules, so the gate's `guards` step has nothing left to say here.
    { name: 'tree-rules', command: ['node', 'tooling/tree-rules/main.ts'] },
  ]
}

/** What still has to run to judge these outcomes: a red `features` is the lander's to repair only for what a red `map` names. */
const generatorsFor = (outcomes: ReadonlyArray<StepOutcome>): ReadonlyArray<LintStep> =>
  outcomes.some(outcome => outcome.name === 'features' && outcome.code !== 0)
    ? Preflight.steps.filter(step => step.name === 'regen' || step.name === 'map')
    : []

// eslint-disable-next-line no-control-regex -- the color codes vitest prints when it is told to
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/gu, '')

/** What a vitest run says it ran. A run that names no test proves nothing, whatever its exit code. */
const testsRun = (outcome: StepOutcome) => {
  const text = plain(`${outcome.stdout}\n${outcome.stderr}`)
  const count = (label: string) => Number(new RegExp(`^\\s*${label}\\s.*?(\\d+) passed`, 'mu').exec(text)?.[1] ?? 0)
  const failed = new Set<string>()
  const timedOut = new Set<string>()
  // vitest names the tests that share one error, then the error.
  let named: Array<string> = []
  for (const line of text.split('\n')) {
    const name = /^\s*FAIL\s+(?:\|[^|]+\|\s+|unit\s+)?(.+)$/u.exec(line)?.[1]?.trim()
    if (name !== undefined) {
      named.push(name)
      failed.add(name)
    } else if (named.length > 0 && line.trim() !== '') {
      if (/^\s*(?:\w*Error: )?(?:Test|Hook) timed out in \d+ ?ms/u.test(line)) for (const each of named) timedOut.add(each)
      named = []
    }
  }

  return { files: count('Test Files'), tests: count('Tests'), failed: [...failed].filter(test => !timedOut.has(test)), timedOut: [...timedOut] }
}

const TreeReport = Schema.fromJsonString(
  Schema.Struct({ rulesRun: Schema.Number, reds: Schema.Array(Schema.Struct({ rule: Schema.String, file: Schema.String, message: Schema.String })) }),
)

/**
 * What `tooling/tree-rules/main.ts` found. It exits 2 when it judged nothing; an exit 0 that names no rule proves as little.
 * Without a report the step is red by its exit code, as any other step is.
 */
const treeRulesOf = (outcome: StepOutcome) => {
  const report = Option.getOrUndefined(Schema.decodeUnknownOption(TreeReport)(outcome.stdout.trim()))
  return { reds: report?.reds ?? [], judged: outcome.code !== 2 && (outcome.code !== 0 || (report?.rulesRun ?? 0) > 0) }
}

/** What a red step says for itself. The tree rules print one JSON line for programs, so it is spelled out here. */
const outputOf = (outcome: StepOutcome) => {
  const { reds } = outcome.name === 'tree-rules' ? treeRulesOf(outcome) : { reds: [] }
  return reds.length === 0 ? `${outcome.stdout}\n${outcome.stderr}` : reds.map(red => `${red.rule} ${red.file}: ${red.message}`).join('\n')
}

const Verdict = Schema.Struct({
  green: Schema.Boolean,
  /** One line per red: the step and what it found. */
  reds: Schema.Array(Schema.String),
  repaired: Schema.Array(Schema.String),
  /** Rule tests out of time, and `tree-rules` when it judged nothing: no verdict on them, so the run is neither red for them nor green. */
  unchecked: Schema.Array(Schema.String),
  rules: Schema.Struct({ files: Schema.Int, tests: Schema.Int }),
  millis: Schema.Int,
  steps: Schema.Array(Schema.Struct({ name: Schema.String, code: Schema.Int, millis: Schema.Int })),
})

/** The verdict of a finished run: every red, with the rule tests' failures by name. */
const verdictOf = (input: { readonly outcomes: ReadonlyArray<StepOutcome>; readonly millis: number }): typeof Verdict.Type => {
  const rules = input.outcomes.find(outcome => outcome.name === 'rules')
  const ran = rules === undefined ? { files: 0, tests: 0, failed: [], timedOut: [] } : testsRun(rules)
  const tree = input.outcomes.find(outcome => outcome.name === 'tree-rules')
  const judged = tree === undefined ? { reds: [], judged: true } : treeRulesOf(tree)
  const onlyLate = ran.timedOut.length > 0 && ran.failed.length === 0 && ran.tests > 0
  const outcomes = input.outcomes.map(outcome => {
    if (outcome.name === 'tree-rules' && !judged.judged) return { ...outcome, code: 0 }
    if (outcome.name !== 'rules') return outcome
    if (ran.tests === 0 && outcome.code === 0) return { ...outcome, code: 1 }
    return onlyLate ? { ...outcome, code: 0 } : outcome
  })
  const { failing, repaired, features } = Preflight.judge(outcomes)
  const reds = failing.flatMap(name => {
    // By rule and file, without the message: it can hold a line number, which moves and would hide that main has the red too.
    if (name === 'tree-rules' && judged.reds.length > 0) return [...new Set(judged.reds.map(red => `tree-rules: ${red.rule} ${red.file}`))]
    if (name === 'features' && features.length > 0) return features.map(finding => `features: ${finding}`)
    if (name !== 'rules') return [name]
    if (ran.failed.length > 0) return ran.failed.map(test => `rules: ${test}`)
    return [ran.tests === 0 ? 'rules: no test ran' : 'rules']
  })
  const unchecked = [...ran.timedOut.map(test => `${test} (out of time)`), ...(judged.judged ? [] : ['tree-rules (it judged nothing)'])]
  return {
    green: failing.length === 0 && unchecked.length === 0,
    reds,
    repaired: [...repaired],
    unchecked,
    rules: { files: ran.files, tests: ran.tests },
    millis: Math.round(input.millis),
    steps: outcomes.map(outcome => ({ name: outcome.name, code: outcome.code, millis: Math.round(outcome.millis) })),
  }
}

/** Red wins; a run with a rule nobody judged is not checked, which is not a pass. */
const exitCode = (verdict: typeof Verdict.Type) => (verdict.reds.length > 0 ? 1 : verdict.green ? 0 : 2)

/** The rules nobody judged, for the last line. */
const late = (verdict: typeof Verdict.Type) => (verdict.unchecked.length === 0 ? '' : `; not checked: ${verdict.unchecked.join('; ')}`)

/** What this check leaves to the gate, so a green verdict never reads as proof of it: the generators that did not run, and the slow tests. */
const uncovered = (steps: ReadonlyArray<{ readonly name: string }>) => {
  const missing = ['regen', 'map'].filter(name => !steps.some(step => step.name === name))
  return [
    ...(missing.length === 0 ? [] : [`not checked: ${missing.join(', ')} (generated files); the landing gate checks and repairs them`]),
    `not checked: ${slowGuards.size} slow tests (${[...slowGuards].map(file => file.split('/').at(-1)?.replace('.test.ts', '')).join(', ')}); the landing gate runs them`,
  ]
}

/** The step a red line names: `rules: <test>` is the rules step. */
const stepOf = (red: string) => red.split(':')[0] ?? red

/**
 * The reds a line answers for: those main does not have too. A rule test and a features finding are compared by name;
 * another step only by the step, so a line with its own type error on a main with a type error passes here and meets the gate, which compares both
 * outputs. The check before the queue never refuses a line for main's red.
 */
const ownReds = (input: { readonly line: ReadonlyArray<string>; readonly main: ReadonlyArray<string> }) => input.line.filter(red => !input.main.includes(red))

export const QuickPreflight = { steps: quickSteps, generatorsFor, verdictOf, testsRun, exitCode, late, uncovered, outputOf, stepOf, ownReds, schema: Verdict }

class QuickPreflightRed extends Schema.TaggedError<QuickPreflightRed>()('QuickPreflightRed', { message: Schema.String, code: Schema.Int }) {
  override readonly [Runtime.errorExitCode] = this.code
  override readonly [Runtime.errorReported] = false
}

const git = (...args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const child = yield* ChildProcess.make('git', [...args], { stdin: 'ignore', stderr: 'inherit' })
      const text = yield* Stream.mkString(Stream.decodeText(child.stdout))
      const code = Number(yield* child.exitCode)
      if (code !== 0) {
        yield* Console.error(`preflight: \`git ${args.join(' ')}\` exited ${code}. Fetch main (\`jj git fetch\`) or name the base with --base <rev>.`)
        return yield* new QuickPreflightRed({ message: 'git failed', code: 2 })
      }

      return text.trim()
    }),
  )

const lines = (text: string) => text.split('\n').filter(line => line !== '')

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const value = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  const started = yield* Clock.currentTimeMillis
  const base = value('--base') ?? (yield* git('merge-base', 'HEAD', 'origin/main'))
  const changed = [...lines(yield* git('diff', '--name-only', '--no-renames', base)), ...lines(yield* git('ls-files', '--others', '--exclude-standard'))]
  const deleted = lines(yield* git('diff', '--name-only', '--no-renames', '--diff-filter=D', base))
  const oxlintMoved = GateSteps.oxlintMoved({ changed, diff: yield* git('diff', '-U0', base, '--', ...GateSteps.oxlintVersionFiles) })
  const rules = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_RULE_TESTS_COMMAND')))
  const only = value('--only')?.split(',')
  // With no change list the plan is every step, whole: what `--only` picks from.
  const planned = quickSteps(
    only === undefined ? { changed, deleted, oxlintMoved, rules: rules?.split(' ') } : { changed: [], deleted: [], rules: rules?.split(' ') },
  )
  const steps = only === undefined ? planned : planned.filter(step => only.includes(step.name))
  const concurrency = Number(value('--concurrency') ?? 3)
  const first = yield* LintAll.runAll({ steps, concurrency })
  const generators = generatorsFor(first)
  const outcomes = generators.length === 0 ? first : [...first, ...(yield* LintAll.runAll({ steps: generators, concurrency }))]
  const verdict = verdictOf({ outcomes, millis: (yield* Clock.currentTimeMillis) - started })
  for (const outcome of outcomes) {
    if (outcome.code === 0) continue
    yield* Console.error(`== ${outcome.name} (exit ${outcome.code})\n${Preflight.excerpt(outputOf(outcome))}`)
  }
  const open = (name: string) => verdict.unchecked.some(each => each.startsWith('tree-rules (') === (name === 'tree-rules')) && name.endsWith('rules')
  for (const step of verdict.steps)
    yield* Console.error(`${step.code !== 0 ? 'red' : open(step.name) ? '?  ' : 'ok '} ${step.name} ${(step.millis / 1000).toFixed(1)} s`)
  const file = value('--json')
  if (file !== undefined) {
    yield* fs.writeFileString(path.resolve(file), `${JSON.stringify(verdict)}\n`)
    // The excerpt above is short; the whole output of a red step stays beside the verdict.
    for (const outcome of outcomes) if (outcome.code !== 0) yield* fs.writeFileString(`${path.resolve(file)}.${outcome.name}.log`, plain(outputOf(outcome)))
  }
  if (only === undefined) for (const line of uncovered(verdict.steps)) yield* Console.error(line)
  const repaired = verdict.repaired.length === 0 ? '' : `; the lander repairs ${verdict.repaired.join(', ')}`
  const scope = `${changed.length} changed files, ${verdict.rules.tests} rule tests in ${verdict.rules.files} files, ${(verdict.millis / 1000).toFixed(1)} s`
  if (verdict.green) return yield* Console.error(`preflight: green (${scope})${repaired}`)
  for (const red of verdict.reds) yield* Console.error(`red: ${red}`)
  const summary =
    verdict.reds.length === 0 ? `not green (${scope})${repaired}` : `${verdict.reds.length} red (${scope})${repaired}; fix them all, then run it again`
  yield* Console.error(`preflight: ${summary}${late(verdict)}`)
  return yield* new QuickPreflightRed({ message: 'preflight not green', code: exitCode(verdict) })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
