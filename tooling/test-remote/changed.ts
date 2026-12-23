import { Console, Effect, FileSystem, Option, Path } from 'effect'
import type { Selection } from '@notrecode/project-checks/contracts'
import { budgeted, TestShards } from '@notrecode/project-checks/test-budget'
import { type FileTrace, select, TestSelectCore, traceOf } from '@notrecode/project-checks/test-select'
import { FleetMap } from '../test-select/fleet-map.ts'
import { type FileDurations, parseDurations } from './durations.ts'

/**
 * The unit files a workspace's change needs, for `unit --changed` and for the preflight. `checks.select` answers from
 * main's test map. An agent waits for `--changed`, so it runs the tree rules, the guards the change touches and about a
 * minute of the closest tests, and names the rest; the preflight stands in for the landing gate and is cut as the gate is.
 *
 * When the record can only say "everything", both take the gate's own cut, minus the files nothing connects to the change:
 * the touched test files (a new one always), every tree guard, then the tests of a touched package and the ones that import
 * a changed module by name. The unit run on main after the push has the rest.
 */

/** The stack `node --run check` reads: everything since this workspace left main, committed or not. */
const stackBase = 'fork_point(@ | main@origin)'

/** The landing gate's own numbers (`LAND_TEST_BUDGET`, `LAND_FILE_MAX`, `LAND_FILE_OVERHEAD` in land-git.sh): recorded seconds. */
const gateBudget = { budgetSeconds: 900, maxFileSeconds: 90, fileOverheadSeconds: 1 }
/**
 * The same for a run an agent waits for: what the tests that are no guard may take together, and what one file may take.
 * `render-parity` alone took 55 of the 162 s of a one-line change on cachyos (2026-12-23), and the gate always runs it.
 */
const agentBudget = { ...gateBudget, budgetSeconds: 60, maxFileSeconds: 30 }
/** What a file without a recorded time counts, as `test:select` counts it. */
const unknownSeconds = 3

/** More unrecorded files than this is a record that cannot answer: the 40 changes landed before 2026-12-23 need 66 to 292 files each. */
const mostUnrecorded = 600
/** More files left over than this are counted; `test:select` lists them. */
const mostNamed = 100

/** `node --run tree:check` as a test: its rules read the whole tree, so any change may break one. */
const treeRules = 'tooling/tree-rules/test/tree-rules.test.ts'

type Selected = Extract<Selection, { _tag: 'Selected' }>

/** `files` ran out of everything the selection could not rule out: the line that ends the verdict. */
const leftLine = (input: { readonly run: number; readonly left: number; readonly to: string; readonly why: string }) =>
  `Narrowed: ${String(input.run)} unit files in this run, ${String(input.left)} left to ${input.to}. Why: ${input.why}`
const toMain = 'the unit run on main after the push'
const toGate = `the landing gate (every tree guard, then the closest tests) and ${toMain}`

interface Asked<E, R> {
  readonly selection: Selection
  readonly changed: ReadonlyArray<string>
  /** Every unit file of the checkout, read only when the record cannot answer. */
  readonly universe: Effect.Effect<ReadonlyArray<string>, E, R>
  readonly durations: FileDurations
  /** What each test file was recorded to read; a file whose reads happen in a child process has none. */
  readonly traces: ReadonlyMap<string, FileTrace>
  readonly text: (file: string) => Effect.Effect<string>
  /** `touched` for an agent that waits, `all` for the preflight, which answers for the gate. */
  readonly guards: 'touched' | 'all'
}

/** The gate's cut of a selection the record cannot carry, and the line that says what it left out. `connected` files run whatever the cut says. */
const cut = Effect.fn('remote tests cut')(function* (input: {
  readonly asked: Pick<Asked<never, never>, 'changed' | 'durations' | 'text'>
  readonly selection: Selected
  readonly connected: ReadonlyArray<string>
  readonly why: string
}) {
  const answer = yield* budgeted({
    ...gateBudget,
    selection: input.selection,
    changed: input.asked.changed,
    durations: { seconds: new Map(Object.entries(input.asked.durations)), unknownSeconds },
    deferOthers: true,
    text: input.asked.text,
  })
  const files = [...new Set([...answer.files, ...input.connected])].sort()
  const left = new Set([...input.selection.files, ...files]).size - files.length

  return { files, left: left === 0 ? undefined : leftLine({ run: files.length, left, to: toMain, why: input.why }) }
})

/** `apps/cli/test: entry-chunk, builtins; apps/web/test: styles`. */
const named = (files: ReadonlyArray<string>) => {
  if (files.length > mostNamed) return `${String(files.length)} files, listed by \`node --run test:select\``
  const folders = Map.groupBy(files, file => file.slice(0, file.lastIndexOf('/')))

  return [...folders]
    .map(([folder, inside]) => `${folder}: ${inside.map(file => file.slice(folder.length + 1).replace(/\.test\.tsx?$/u, '')).join(', ')}`)
    .join('; ')
}

const packageOf = (path: string) => path.split('/').slice(0, 2).join('/')

/**
 * The guards a change leaves to the gate. One is kept when anything but being a guard selected it, when it is new or
 * edited, and, where no input of it was ever recorded, when the change is in its own package.
 */
const guardsLeft = (asked: Pick<Asked<never, never>, 'changed' | 'traces'>, selection: Selected) => {
  const changed = new Set(asked.changed)
  const packages = new Set(asked.changed.map(packageOf))
  const unrecorded = new Set(selection.unrecorded)
  const untouched: Array<string> = []
  const unknown: Array<string> = []
  for (const file of TestSelectCore.treeGuardsIn(selection.files)) {
    const why = selection.why?.[file]
    if (file === treeRules || changed.has(file) || unrecorded.has(file) || why === undefined || why.some(reason => reason !== 'tree-guard')) continue
    const trace = asked.traces.get(file)
    // Not what it only looked for: every test looks for its own snapshot, also one whose real reads happen in a child process.
    const recorded = trace !== undefined && trace.read.length + trace.listed.length > 0
    if (recorded) untouched.push(file)
    else if (!packages.has(packageOf(file))) unknown.push(file)
  }

  return { untouched, unknown }
}

/** The files of a selection the record can carry. Each one selected runs or is named in `left`. */
const narrowed = Effect.fn('remote tests narrowed')(function* (asked: Omit<Asked<never, never>, 'universe' | 'selection'>, selection: Selected) {
  const guards = asked.guards === 'all' ? { untouched: [], unknown: [] } : guardsLeft(asked, selection)
  const skipped = new Set([...guards.untouched, ...guards.unknown])
  const files = selection.files.filter(file => !skipped.has(file))
  const answer = yield* budgeted({
    ...(asked.guards === 'all' ? gateBudget : agentBudget),
    selection: { ...selection, files },
    changed: asked.changed,
    durations: { seconds: new Map(Object.entries(asked.durations)), unknownSeconds },
    text: asked.text,
  })
  // An edited test is what the agent asks about, and the tree rules are its `tree:check`: both run whatever they take.
  const always = asked.guards === 'all' ? [] : files.filter(file => file === treeRules || asked.changed.includes(file))
  const run = [...new Set([...answer.files, ...always])].sort()
  const late = files.filter(file => !run.includes(file))
  const left = skipped.size + late.length
  if (left === 0) return { files: run, left: undefined }
  const lines = [
    ...(guards.untouched.length === 0 ? [] : [`Tree guards left out, the change touches nothing they are recorded to read: ${named(guards.untouched)}`]),
    ...(guards.unknown.length === 0 ? [] : [`Tree guards left out, no recorded input: ${named(guards.unknown)}`]),
    ...(late.length === 0 ? [] : [`Tests left out, the run would take too long: ${named(late)}`]),
  ]
  const to = asked.guards === 'all' ? toMain : toGate

  return { files: run, left: [...lines, leftLine({ run: run.length, left, to, why: 'the lines above name them.' })].join('\n') }
})

/** The files an answer of `checks.select` stands for. */
const filesFor = Effect.fn('remote tests files for')(function* <E, R>(asked: Asked<E, R>) {
  const { selection } = asked
  if (selection._tag === 'Full') {
    const paths = [...selection.paths.slice(0, 3), ...(selection.paths.length > 3 ? [`${String(selection.paths.length - 3)} more`] : [])]

    return yield* cut({
      asked,
      selection: TestShards.boundedFrom({ refused: selection, universe: yield* asked.universe }),
      connected: [],
      why: TestSelectCore.fullReason({ ...selection, paths }),
    })
  }
  // A workspace that ran a few files has a record of those alone, and the selector then takes every other file.
  if (selection.unrecorded.length > mostUnrecorded) {
    const unrecorded = new Set(selection.unrecorded)

    return yield* cut({
      asked,
      selection: { ...selection, recorded: selection.files.length, unrecorded: [] },
      connected: selection.files.filter(file => !unrecorded.has(file)),
      why: `this workspace has no record of ${String(unrecorded.size)} unit files (node_modules/.vitest), so nothing can tell whether the change reaches them.`,
    })
  }

  return yield* narrowed(asked, selection)
})

/** Asks `checks.select` for the workspace at `root`, the same selector the landing's affected gate asks; `seconds` is what the map recorded per file. */
const changedFiles = Effect.fn('remote tests changed files')(function* (input: { readonly root: string; readonly guards: 'touched' | 'all' }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const read = (file: string) => fs.readFileString(path.join(input.root, file)).pipe(Effect.orElseSucceed(() => ''))
  if (input.guards === 'touched') yield* Console.error(FleetMap.describe(yield* FleetMap.ensure(input.root)))
  const answer = yield* select({ directory: input.root, base: stackBase })
  const seconds = parseDurations({ text: yield* read(FleetMap.resultsFile), project: 'unit' })
  const chosen = yield* filesFor({
    selection: answer.selection,
    changed: answer.changed,
    universe: TestSelectCore.unitFiles(input.root),
    durations: seconds,
    traces: Option.getOrElse(yield* traceOf(input.root), () => new Map<string, FileTrace>()),
    text: read,
    guards: input.guards,
  })

  return { ...chosen, seconds }
})

export const ChangedFiles = { of: changedFiles, filesFor }
