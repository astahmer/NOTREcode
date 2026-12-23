import { Gates } from '../land/gates.ts'
import { selectLintable } from '../lint-changed/main.ts'

/**
 * Which static gate steps a batch's changed paths can reach (owner, 2026-12-17: "skip a check the change cannot affect,
 * not only tests"). A static step whose declared paths (`tooling/land/gates.ts`, the table the land tool reuses results
 * by) no changed path touches is skipped. Inside a lint that runs, oxlint reads the changed files and each whole-tree
 * step runs only when a path it reads moved. The typecheck already narrows itself to the changed packages and their
 * dependents (`tooling/typecheck/affected.ts`) and regen to the generators whose inputs moved. The system step's always
 * files (the CLI bundle smoke) skip a batch that changes only unit tests and paths no gate reads. An edited test file
 * reaches neither regen (unless a generator's inputs glob names it) nor the feature map (which asks only whether a test
 * file exists); features still reads it, a proof names its test. A toolchain path (a
 * manifest, the lockfile, a root tsconfig) runs everything. Main's CI runs every step in full after the push, so a
 * narrowing this misses is caught there.
 */

/** The lint-all step names, in its order (gate-steps.test.ts holds this list and land-git.sh's to lint-all's own). */
const lintSteps = ['oxlint', 'cycles', 'unused', 'boundaries', 'toolchain-pin', 'dependency-pins', 'plans', 'commands'] as const
type LintStep = (typeof lintSteps)[number]

const toolchain: ReadonlySet<string> = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.node-version',
  'tsconfig.json',
  'tsconfig.base.json',
])

/** The toolchain paths whose text says whether oxlint itself moved. The others (node, a tsconfig) always count as moved. */
const oxlintVersionFiles = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'] as const

/**
 * Whether a toolchain change moves the linter, so that an untouched file can turn red. The rules live in the repository
 * (`tooling/antislop/` imports no package) and oxlint's version stands on every line that names it, so a manifest or
 * lockfile diff with no such line leaves the verdict of the untouched files as it was. `diff` is the `git diff` of
 * `oxlintVersionFiles`.
 */
const oxlintMoved = (input: { readonly changed: ReadonlyArray<string>; readonly diff: string }) =>
  input.changed.some(file => toolchain.has(file) && !oxlintVersionFiles.some(each => each === file)) || /^[+-].*oxlint/mu.test(input.diff)

const codeExtension = /\.(?:[cm]?[jt]sx?|jsonc?)$/u
const manifest = (file: string) => file === 'package.json' || file.endsWith('/package.json')
const under = (file: string, ...prefixes: ReadonlyArray<string>) => prefixes.some(prefix => file.startsWith(prefix))
const rootMarkdown = (file: string) => !file.includes('/') && file.endsWith('.md')

/** A unit test file: never in the CLI bundle, so the bundle smoke has nothing new to prove for it. */
const unitTest = (file: string) => /\/test\/.+\.test\.[cm]?[jt]sx?$/u.test(file) && !file.includes('.system.test.')

const testFile = (file: string) => /\/test\/.+\.test\.[cm]?[jt]sx?$/u.test(file)

/**
 * Whether a step reads a changed path past its declared trees: a test file only where its content can change the answer.
 * Every generator input glob that can name a test file sits under a `src/` tree (`tooling/regen/generated.ts`).
 */
const stepReads = (input: { readonly step: string; readonly file: string; readonly deleted: ReadonlySet<string> }) => {
  if (!testFile(input.file)) return true
  if (input.step === 'regen') return input.file.includes('/src/')
  if (input.step === 'map') return input.deleted.has(input.file)
  return true
}

/** The changed paths each whole-tree lint step reads. */
const lintReaders = {
  cycles: file => manifest(file) || under(file, 'tooling/workspace-cycles/'),
  unused: file => codeExtension.test(file) || under(file, 'tooling/knip/'),
  boundaries: file =>
    manifest(file) || (under(file, 'plugins/', 'packages/', 'apps/') && codeExtension.test(file)) || under(file, 'tooling/plugin-boundaries/'),
  'toolchain-pin': file => manifest(file) || file === '.node-version' || under(file, 'tooling/toolchain-pin/'),
  'dependency-pins': file => manifest(file) || file === 'pnpm-workspace.yaml' || under(file, 'tooling/dependency-pins/', 'tooling/workspace-cycles/'),
  plans: file => under(file, 'plans/', 'tooling/plans-check/') || rootMarkdown(file),
  commands: file => under(file, 'apps/cli/', 'tooling/cli-commands/'),
} satisfies Record<Exclude<LintStep, 'oxlint'>, (file: string) => boolean>

/** The static gate steps land-git.sh runs beside the tests. */
const staticSteps = ['typecheck', 'lint', 'fmt', 'regen', 'map', 'features'] as const
type StaticStep = (typeof staticSteps)[number]

/** What the CLI bundle smoke cannot see change: unit tests and paths no gate reads. */
const outsideBundle = (file: string) => unitTest(file) || under(file, 'plans/', '.agents/', '.github/') || (rootMarkdown(file) && file !== 'VISION.md')

interface GateStepPlan {
  /** The static steps to run; the others are skipped. */
  readonly steps: ReadonlyArray<StaticStep>
  /** The lint-all steps a running lint runs; all of them with no `oxlintFiles` is today's whole lint. */
  readonly lintSteps: ReadonlyArray<LintStep>
  /** The files oxlint reads, or none for the whole tree. */
  readonly oxlintFiles: ReadonlyArray<string> | undefined
  readonly systemAlways: boolean
  /** One clause per narrowed step, for the gate note; empty when everything runs. */
  readonly why: ReadonlyArray<string>
}

const everything: GateStepPlan = { steps: staticSteps, lintSteps, oxlintFiles: undefined, systemAlways: true, why: [] }

/**
 * The plan for one batch. `changed` is every path the batch changes against main; `deleted` the ones it removes (a
 * removed file can break a link or an import elsewhere, so the whole-tree lint steps see it). A toolchain change runs
 * everything; a caller that read `oxlintMoved` as false still gets oxlint on the changed files only.
 */
const plan = (input: {
  readonly changed: ReadonlyArray<string>
  readonly deleted: ReadonlyArray<string>
  readonly oxlintMoved?: boolean | undefined
}): GateStepPlan => {
  const changed = input.changed.filter(file => file !== '')
  const deleted = new Set(input.deleted.filter(file => file !== ''))
  const wholeOxlint = changed.some(file => file === '.oxlintrc.json' || under(file, 'tooling/antislop/'))
  const lintable = selectLintable(changed.filter(file => !deleted.has(file)))
  if (changed.length === 0) return everything
  if (changed.some(file => toolchain.has(file))) {
    if (wholeOxlint || input.oxlintMoved !== false) return everything
    return {
      ...everything,
      lintSteps: lintSteps.filter(step => step !== 'oxlint' || lintable.length > 0),
      oxlintFiles: lintable,
      why: [`oxlint on ${String(lintable.length)} changed file(s): the toolchain change leaves oxlint as it was`],
    }
  }
  const declared = Gates.gateList({ regen: true, budgetRange: { base: '', tip: '' } }).filter(gate => staticSteps.some(step => step === gate.name))
  const reachedBy = (paths: ReadonlyArray<string>) => Gates.selectGates({ changedPaths: paths, declared }).invalidated.map(gate => gate.name)
  const reached = new Set(reachedBy(changed).filter(step => reachedBy(changed.filter(file => stepReads({ step, file, deleted }))).includes(step)))
  // The lint gate's declared paths leave out `plans/`, which its plans step reads: a lint runs when one of its steps does.
  const oxlint = wholeOxlint || lintable.length > 0
  const running = lintSteps.filter(step => (step === 'oxlint' ? oxlint : deleted.size > 0 || changed.some(lintReaders[step])))
  const steps = staticSteps.filter(step => (step === 'lint' ? running.length > 0 : reached.has(step)))
  const why: Array<string> = []
  const skippedSteps = staticSteps.filter(step => !steps.includes(step))
  if (skippedSteps.length > 0) why.push(`skipped ${skippedSteps.join(',')}: no path they read changed`)
  const skippedLint = lintSteps.filter(step => !running.includes(step))
  if (running.length > 0 && !wholeOxlint && oxlint) why.push(`oxlint on ${String(lintable.length)} changed file(s)`)
  if (running.length > 0 && skippedLint.length > 0) why.push(`lint skipped ${skippedLint.join(',')}`)

  const systemAlways = !changed.every(outsideBundle)
  if (!systemAlways) why.push('system always files skipped: nothing the CLI bundle holds changed')

  return { steps, lintSteps: running, oxlintFiles: wholeOxlint ? undefined : lintable, systemAlways, why }
}

export const GateSteps = { lintSteps, staticSteps, toolchain, oxlintVersionFiles, oxlintMoved, plan }
